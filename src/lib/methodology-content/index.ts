import { DEFINITIONS_SECTION_ID } from "../definitions";
import { BLACKLIST_SECTION_CONTENT } from "./blacklist";
import { CHAIN_HEALTH_SECTION_CONTENT } from "./chain-health";
import { DEPEG_RESOLVER_SECTION_CONTENT } from "./depeg-resolver";
import { DEPENDENCY_EXPOSURE_SECTION_CONTENT } from "./dependency-exposure";
import { INFRASTRUCTURE_SECTION_CONTENT } from "./infrastructure";
import { LIFECYCLE_PHASES_SECTION_CONTENT } from "./lifecycle";
import { LIQUIDITY_SECTION_CONTENT } from "./liquidity";
import { MINT_AUTHORITY_SCORE_SECTION_CONTENT } from "./mint-authority";
import { MINT_BURN_FLOW_SECTION_CONTENT } from "./mint-burn";
import { PEGSCORE_DEWS_SECTION_CONTENT } from "./pegscore-dews";
import { PRICING_PIPELINE_SECTION_CONTENT } from "./pricing";
import { REDEMPTION_BACKSTOP_SECTION_CONTENT } from "./redemption";
import { SAFETY_SCORES_SECTION_CONTENT } from "./safety";
import { STABILITY_INDEX_SECTION_CONTENT } from "./stability";
import { YIELD_SECTION_CONTENT } from "./yield";

export {
  LIFECYCLE_PHASES_SECTION_ANCHOR,
  METHODOLOGY_METRIC_SECTION_IDS,
  METHODOLOGY_SECTIONS,
  METHODOLOGY_SECTION_ANCHORS,
  METHODOLOGY_SECTION_IDS,
  methodologyAnchorFor,
  type MethodologySectionAnchor,
  type MethodologySectionKey,
  type MetricKey,
} from "../methodology-anchors";
export type { MethodologySectionContent } from "./shared";
export { LIFECYCLE_PHASES_SECTION_CONTENT } from "./lifecycle";
export {
  PRICE_MARKET_CHECKS_EXPLANATION,
  PRICING_PIPELINE_SECTION_CONTENT,
  VERIFIED_SUPPLY_EXPLANATION,
} from "./pricing";
export { PSI_REFERENCE_ADMISSION_DESCRIPTION, STABILITY_INDEX_SECTION_CONTENT } from "./stability";
export { SAFETY_SCORES_SECTION_CONTENT } from "./safety";
export { DEPENDENCY_EXPOSURE_SECTION_CONTENT } from "./dependency-exposure";
export { MINT_AUTHORITY_SCORE_SECTION_CONTENT } from "./mint-authority";
export { INFRASTRUCTURE_SECTION_CONTENT } from "./infrastructure";
export { LIQUIDITY_SECTION_CONTENT } from "./liquidity";
export { AUTOUSD_REDEMPTION_RULE, REDEMPTION_BACKSTOP_SECTION_CONTENT } from "./redemption";
export { MINT_BURN_FLOW_SECTION_CONTENT, USDT_ISSUANCE_PRESSURE_DESCRIPTION } from "./mint-burn";
export {
  MORPHO_NET_YIELD_DESCRIPTION,
  YIELD_POOL_DELIVERY_PARAGRAPH,
  YIELD_REVIEWED_HOLD_DESCRIPTION,
  YIELD_SECTION_CONTENT,
} from "./yield";
export {
  DEPEG_BINANCE_CONFIRMATION_DESCRIPTION,
  DEPEG_INCIDENT_PEAK_DESCRIPTION,
  DEPEG_PEER_DIVERGENCE_DESCRIPTION,
  DEPEG_REFERENCE_SESSION_DESCRIPTION,
  PEGSCORE_DEWS_SECTION_CONTENT,
} from "./pegscore-dews";
export { BLACKLIST_SECTION_CONTENT } from "./blacklist";
export { DEPEG_RESOLVER_SECTION_CONTENT } from "./depeg-resolver";
export { CHAIN_HEALTH_SECTION_CONTENT } from "./chain-health";

/** Published reading order; Definitions has its own Markdown appendix. */
export const METHODOLOGY_SECTION_ROSTER = [
  { key: "lifecycle", section: LIFECYCLE_PHASES_SECTION_CONTENT, label: "Lifecycle Phases", markdown: false },
  { key: "pricing", section: PRICING_PIPELINE_SECTION_CONTENT, label: "Pricing Pipeline", markdown: true },
  { key: "stability", section: STABILITY_INDEX_SECTION_CONTENT, label: "Stability Index", markdown: true },
  { key: "safety", section: SAFETY_SCORES_SECTION_CONTENT, label: "Safety Scores", markdown: true },
  { key: "exposure", section: DEPENDENCY_EXPOSURE_SECTION_CONTENT, label: "Exposure Mode", markdown: true },
  { key: "mint-authority", section: MINT_AUTHORITY_SCORE_SECTION_CONTENT, label: "Mint Authority Score", markdown: true },
  { key: "infrastructure", section: INFRASTRUCTURE_SECTION_CONTENT, label: "Infrastructure", markdown: true },
  { key: "liquidity", section: LIQUIDITY_SECTION_CONTENT, label: "Liquidity Score", markdown: true },
  { key: "redemption", section: REDEMPTION_BACKSTOP_SECTION_CONTENT, label: "Redemption Backstop", markdown: true },
  { key: "mint-burn", section: MINT_BURN_FLOW_SECTION_CONTENT, label: "Mint/Burn Flow", markdown: true },
  { key: "yield", section: YIELD_SECTION_CONTENT, label: "Yield Intelligence", markdown: true },
  { key: "peg-dews", section: PEGSCORE_DEWS_SECTION_CONTENT, label: "PegScore + DEWS", markdown: true },
  { key: "resolver", section: DEPEG_RESOLVER_SECTION_CONTENT, label: "Depeg Duration Resolver", markdown: true },
  { key: "blacklist", section: BLACKLIST_SECTION_CONTENT, label: "Blacklist Tracker", markdown: true },
  { key: "chain-health", section: CHAIN_HEALTH_SECTION_CONTENT, label: "Chain Health Score", markdown: true },
  { key: "definitions", section: { id: DEFINITIONS_SECTION_ID }, label: "Definitions", markdown: false },
] as const;

export const METHODOLOGY_INDEX_SECTION_CONTENT = METHODOLOGY_SECTION_ROSTER.flatMap(({ section, markdown }) =>
  markdown ? [section] : [],
);
