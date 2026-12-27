import { STATIC_COMPARE_PAIRS, buildStaticComparisonSlug } from "./compare-pairs.ts";

/** PT1's five-profile cohort. Other profiles keep their live-only History. */
/** @type {ReadonlySet<string>} */
export const STABLECOIN_DETAIL_HISTORY_PILOT_IDS = new Set([
  "usdt-tether",
  "usdc-circle",
  "tusd-trueusd",
  "dai-makerdao",
  "fdusd-first-digital",
]);

/** The sitemap uses this legacy export to date all briefs against redemption evidence. */
/** @type {ReadonlySet<string>} */
export const COMPARISON_EVIDENCE_PILOT_SLUGS = new Set(
  STATIC_COMPARE_PAIRS.map(([left, right]) => buildStaticComparisonSlug(left, right)),
);

/**
 * Chain profiles with the bounded (20-row) recorded-contract table.
 * `cohort: "c6-original"` marks the three hubs that shipped first (Solana,
 * Base, Tron) so the #1730 C6 comparison keeps them separable from the
 * `"c6-expansion"` hubs added on 2026-12-03 through its 2027-01-21 readout.
 */
/** @type {ReadonlyArray<{ chain: string, chainName: string, cohort: "c6-original" | "c6-expansion" }>} */
export const CHAIN_CONTRACT_TABLE_PILOTS = [
  { chain: "solana", chainName: "Solana", cohort: "c6-original" },
  { chain: "base", chainName: "Base", cohort: "c6-original" },
  { chain: "tron", chainName: "Tron", cohort: "c6-original" },
  { chain: "ethereum", chainName: "Ethereum", cohort: "c6-expansion" },
  { chain: "arbitrum", chainName: "Arbitrum", cohort: "c6-expansion" },
  { chain: "polygon", chainName: "Polygon", cohort: "c6-expansion" },
  { chain: "monad", chainName: "Monad", cohort: "c6-expansion" },
  { chain: "celo", chainName: "Celo", cohort: "c6-expansion" },
  { chain: "hyperliquid", chainName: "Hyperliquid L1", cohort: "c6-expansion" },
];
