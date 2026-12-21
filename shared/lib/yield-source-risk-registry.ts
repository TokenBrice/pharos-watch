import { isValidIsoDateOnly } from "../types/date-primitives";
import type { YieldDependencyConcentration, YieldVenueRiskTier } from "../types/yield";
import { computeVenueRiskWeighted, deriveVenueRiskTier } from "./yield-scoring";
import type { YieldVenueRiskScores } from "./yield-scoring";

// Shared scores for both Yearn venue slugs (yearn, yearn-finance).
// Edit this constant to update both entries simultaneously.
const YEARN_VENUE_SCORES: YieldVenueRiskScores = {
  audits: 2,
  centralization: 2,
  fundsManagement: 2,
  liquidity: 2,
  operational: 1,
};

// Shared scores for all Morpho venue slugs (morpho, morpho-v1, morpho-blue).
// Edit this constant to update all three entries simultaneously.
const MORPHO_VENUE_SCORES: YieldVenueRiskScores = {
  audits: 2,
  centralization: 4,
  fundsManagement: 3,
  liquidity: 2,
  operational: 2,
};

export interface YieldRiskConfigEntry {
  /**
   * Yearn-style 5-category venue-risk sub-scores (each 1..5, higher = riskier).
   * The coarse {@link YieldVenueRiskTier} and the PYS venue penalty are DERIVED
   * from these via the shared yield-scoring helpers (yield v8.292).
   */
  scores: YieldVenueRiskScores;
  reviewedAt: string;
  confidence?: "verified" | "partial" | "low";
  /** Optional on audit inputs. Runtime rows omit prose; see shared/data/yield-source-risk-rationales.json. */
  rationale?: string;
}

/** Weighted 1..5 venue-risk score for a reviewed config entry. */
export function venueRiskWeightedOf(entry: YieldRiskConfigEntry): number {
  return computeVenueRiskWeighted(entry.scores);
}

/** Coarse tier derived from a reviewed config entry's weighted score. */
export function venueRiskTierOf(entry: YieldRiskConfigEntry): YieldVenueRiskTier {
  return deriveVenueRiskTier(venueRiskWeightedOf(entry));
}

export const YIELD_RISK_CONFIG = {
  // Battle-tested money market since Aave V1 (2020) / V3 (2022); multi-billion-USD TVL
  // across 10+ chains; multiple independent audits and formal verification; mature
  // governance with Umbrella insolvency backstop. Low venue risk.
  "aave-v3": {
    scores: { audits: 1, centralization: 2, fundsManagement: 1, liquidity: 1, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  // Established Compound product line; isolated-asset V3 design has matured since 2022
  // with multiple audits and active COMP governance. Low venue risk.
  "compound-v3": {
    scores: { audits: 1, centralization: 2, fundsManagement: 1, liquidity: 2, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  // SparkLend is an Aave V3 fork deployed by Sky / former MakerDAO; benefits from
  // upstream audit inheritance, has a billion-plus TVL, and is operated through Sky
  // governance. Low venue risk.
  sparklend: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "spark-savings": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 1, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  maple: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  yearn: {
    scores: YEARN_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "yearn-finance": {
    scores: YEARN_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  morpho: {
    scores: MORPHO_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  "morpho-v1": {
    scores: MORPHO_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  // Morpho Blue is the modern immutable lending primitive (January 2024) with a
  // multi-auditor trail and a TVL cohort that has since closed on Aave/Compound
  // scale. Medium venue risk reflects the immutable design limiting remediation
  // paths and the market-creator/allocator risk transfer.
  "morpho-blue": {
    scores: MORPHO_VENUE_SCORES,
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  pendle: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  beefy: {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 2, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  // ── Phase 2 long-tail venues (yield v8.292, reviewed 2026-06-15) ──────────────
  // Uncollateralized / RWA credit (high tier — where `unknown`=0 was most wrong)
  clearpool: {
    scores: { audits: 3, centralization: 5, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  goldfinch: {
    scores: { audits: 2, centralization: 4, fundsManagement: 5, liquidity: 5, operational: 4 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "3jane-lending": {
    scores: { audits: 4, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  centrifuge: {
    scores: { audits: 1, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "flux-finance": {
    scores: { audits: 2, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  cap: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  avantis: {
    scores: { audits: 3, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  // EVM money markets / CDPs
  "euler-v2": {
    scores: { audits: 1, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  gearbox: {
    scores: { audits: 2, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "curve-llamalend": {
    scores: { audits: 3, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "fluid-lending": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  dolomite: {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  exactly: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "fraxlend-v2": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "aave-v4": {
    scores: { audits: 1, centralization: 3, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "compound-v2": {
    scores: { audits: 1, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "felix-cdp": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  frankencoin: {
    scores: { audits: 2, centralization: 1, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  // App-chain / non-EVM lenders
  "kamino-lend": {
    scores: { audits: 1, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 1 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  justlend: {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "benqi-lending": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "aries-markets": {
    scores: { audits: 3, centralization: 5, fundsManagement: 3, liquidity: 5, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "scallop-lend": {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "echelon-market": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "blend-pools-v2": {
    scores: { audits: 3, centralization: 2, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "jupiter-lend": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "hyperlend-pooled": {
    scores: { audits: 3, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  curvance: {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "sovryn-dex": {
    scores: { audits: 5, centralization: 3, fundsManagement: 4, liquidity: 5, operational: 5 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  // ── FU3 Wave 2 venues (yield v8.292, reviewed 2026-06-15) ──────────────────
  truefi: {
    scores: { audits: 3, centralization: 3, fundsManagement: 5, liquidity: 5, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "radiant-v2": {
    scores: { audits: 5, centralization: 5, fundsManagement: 4, liquidity: 5, operational: 5 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "wildcat-protocol": {
    scores: { audits: 3, centralization: 4, fundsManagement: 5, liquidity: 5, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "gains-network": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "venus-core-pool": {
    scores: { audits: 3, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "moonwell-lending": {
    scores: { audits: 4, centralization: 3, fundsManagement: 4, liquidity: 5, operational: 4 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "silo-v2": {
    scores: { audits: 3, centralization: 2, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "sturdy-v2": {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  vesper: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 2, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "convex-finance": {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  liqwid: {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "lista-lending": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  loopscale: {
    scores: { audits: 4, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 5 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "navi-lending": {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "zest-v2": {
    scores: { audits: 3, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  resupply: {
    scores: { audits: 4, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  termmax: {
    scores: { audits: 2, centralization: 2, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  upshift: {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  tectonic: {
    scores: { audits: 4, centralization: 3, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "openeden-usdo": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 2, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  // Venue reviews from the November 2026 coverage-audit queue.
  "sky-lending": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "ethena": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "ondo-yield-assets": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "ethena-usde": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "justlend-v1": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "usual-usd0": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "usd-ai": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "invesco-ustb": {
    scores: { audits: 2, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "pareto-credit": {
    scores: { audits: 2, centralization: 3, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "avant": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "reservoir-protocol": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "avant-avusd": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "noon-capital": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "zerobase-cedefi": {
    scores: { audits: 3, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "falcon-finance": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "yuzu-money": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "inverse-finance-firm": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "bitwise-uscc": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "liquity-v2": {
    scores: { audits: 2, centralization: 1, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "crvusd": {
    scores: { audits: 2, centralization: 2, fundsManagement: 2, liquidity: 2, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "yo-protocol": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "liquity-v1": {
    scores: { audits: 1, centralization: 1, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "origin-dollar": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  // ── Wave 3B Packet Y4a: venues from the 2026-12-01 coverage-audit queue (reviewed 2026-12-06) ──
  tydro: {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  "hyperliquid-earn": {
    scores: { audits: 5, centralization: 5, fundsManagement: 3, liquidity: 2, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  accountable: {
    scores: { audits: 2, centralization: 4, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  "apyx-protocol": {
    scores: { audits: 2, centralization: 5, fundsManagement: 5, liquidity: 5, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  spiko: {
    scores: { audits: 2, centralization: 4, fundsManagement: 2, liquidity: 4, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  infinifi: {
    scores: { audits: 2, centralization: 3, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  "fluid-lite": {
    scores: { audits: 3, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  lagoon: {
    scores: { audits: 2, centralization: 5, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  frax: {
    scores: { audits: 2, centralization: 4, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-06",
  },
  "aegis-yusd": {
    scores: { audits: 2, centralization: 5, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-06",
  },
  // ── Wave 3B Packet Y4b: remaining coverage-audit venues (reviewed 2026-12-07) ──
  "circle-usyc": {
    scores: { audits: 4, centralization: 4, fundsManagement: 2, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "fx-protocol": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "vaneck-treasury-fund": {
    scores: { audits: 2, centralization: 4, fundsManagement: 2, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  current: {
    scores: { audits: 2, centralization: 3, fundsManagement: 2, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "openeden-tbill": {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "mystic-finance-lending": {
    scores: { audits: 2, centralization: 5, fundsManagement: 3, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  gaib: {
    scores: { audits: 4, centralization: 5, fundsManagement: 5, liquidity: 4, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  autofinance: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 2 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  save: {
    scores: { audits: 2, centralization: 2, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "mellow-core": {
    scores: { audits: 2, centralization: 3, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  // ── Wave 4-YR Batch 1: newly surfaced PR #2598 venues (reviewed 2026-12-07) ──
  concentrator: {
    scores: { audits: 2, centralization: 3, fundsManagement: 3, liquidity: 3, operational: 3 },
    confidence: "verified",
    reviewedAt: "2026-12-07",
  },
  "flying-tulip-ftusd": {
    scores: { audits: 3, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 4 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  "midas-rwa": {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 3, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
  onre: {
    scores: { audits: 2, centralization: 4, fundsManagement: 4, liquidity: 4, operational: 3 },
    confidence: "partial",
    reviewedAt: "2026-12-07",
  },
} satisfies Record<string, YieldRiskConfigEntry>;

export type YieldRiskConfigProtocol = keyof typeof YIELD_RISK_CONFIG;

export const YIELD_RISK_CONFIG_PROTOCOLS = Object.keys(
  YIELD_RISK_CONFIG,
) as readonly YieldRiskConfigProtocol[];

const YIELD_RISK_CONFIG_PROTOCOL_ALIASES: Record<string, YieldRiskConfigProtocol> = {
  aave: "aave-v3",
  compound: "compound-v3",
  spark: "sparklend",
  "spark-lend": "sparklend",
  // Phase 2 venue slug variants → canonical reviewed key
  "clearpool-lending": "clearpool",
  sovryn: "sovryn-dex",
  fraxlend: "fraxlend-v2",
  // A8: DeFiLlama project slugs that name an already-reviewed venue, so the
  // auto-discovery `pool.project` slot resolves a tier instead of staying unknown.
  "pendle-v2": "pendle",
  sdai: "spark-savings",
  "centrifuge-protocol": "centrifuge",
};

/**
 * Venue protocol of every tracked variant child, keyed by the child's stablecoin
 * id (A8). Wrapper children publish their own `onchain:<childId>` /
 * `linked-variant:<childId>:...` rows, whose source keys carry no venue, so the
 * child id is the only stable identifier for the vault that generates the yield.
 *
 * Values are venue protocol slugs, not necessarily reviewed keys: a reviewed
 * slug resolves a venue-risk tier, an unreviewed one keeps the tier `unknown`
 * and is surfaced by the coverage-audit venue queue (A10) for review — never
 * backfill a guessed tier here.
 */
export const YIELD_VARIANT_CHILD_VENUE_PROTOCOLS: Readonly<Record<string, string>> = {
  // October 2026 addition wave: exact vault identities and lender adapters
  // reviewed in shared/data/coverage-dispositions/dependency-target-dispositions.ts.
  // The curator/brand is not the lending venue (including Pendle and Sky vaults).
  "senpyusdmain-sentora": "morpho-blue",
  "senpyusdprimev2-sentora": "morpho-blue",
  "senrlusdv2-sentora": "morpho-blue",
  "senpathusd-sentora": "morpho-blue",
  "senpyusdpst-sentora": "morpho-blue",
  "senpyusdmwin-sentora": "morpho-blue",
  "sxsrlusd-sentora": "morpho-blue",
  "krusdc-keyrock": "morpho-blue",
  "arcusdc-galaxy": "morpho-blue",
  "armusdcs-wintermute": "morpho-blue",
  "pendleusdc-pendle": "morpho-blue",
  "skymoneyusdsflagship-sky": "morpho-blue",
  "skymoneyusdtsavings-sky": "morpho-blue",
  "sirloinusdc-steakhouse": "morpho-blue",
  "steakusdg-steakhouse": "morpho-blue",
  "steakeurcv-steakhouse": "morpho-blue",
  "kpkusdcyield-kpk": "morpho-blue",
  "kpkusdcprime-kpk": "morpho-blue",
  "gusdcq-galaxy": "morpho-blue",
  "gusdtq-galaxy": "morpho-blue",
  "gtusdtp-gauntlet": "morpho-blue",
  "steakcusdc-steakhouse": "morpho-blue",
  "bbqusdc-steakhouse-v2": "morpho-blue",
  "cscbusdc-clearstar": "morpho-blue",
  "ethenausdc-steakhouse": "morpho-blue",
  "steakusdc-steakhouse-base": "morpho-blue",
  "gpyusdse-galaxy": "morpho-blue",
  "hyperusdca-hyperithm": "morpho-blue",
  "sparkusdc-spark": "morpho-blue",
  "sparkusdtbc-spark": "morpho-blue",
  "syrupusdg-maple": "maple",
  "bbqusdc-steakhouse": "morpho-blue",
  "gtusdc-gauntlet": "morpho-blue",
  "gtusdcp-gauntlet": "morpho-blue",
  "sdai-sky": "spark-savings",
  "sgho-aave": "aave-v3",
  "steakusdc-steakhouse": "morpho-blue",
  "steakusdt-steakhouse": "morpho-blue",
  "stkgho-umbrella-aave": "aave-v3",
  "susdc-spark": "spark-savings",
  "susdt-spark": "spark-savings",
  "syrupusdc-maple": "maple",
  "syrupusdt-maple": "maple",
  "ybold-yearn": "yearn",
  "yvusdc-yearn": "yearn",
  "yvusd-yearn": "yearn",
  // Children whose wrapper venue is reviewed but was unpublished (A8): the Sky
  // savings-rate stack (sUSDS/stUSDS carry the reviewed Sky/Spark savings-rate
  // surface, same as the sDAI/Spark entries above), Cap's staked cUSD, and
  // Curve's crvUSD savings wrapper (crvUSD borrower interest = LlamaLend).
  "stusds-sky": "spark-savings",
  "susds-sky": "spark-savings",
  "stcusd-cap": "cap",
  "scrvusd-curve": "curve-llamalend",
  // Issuer-wrapper identities resolve against the independent venue reviews
  // above; protocols without a review retain an unknown tier.
  "savusd-avant": "avant",
  "sfrxusd-frax": "frax",
  "sfrax-frax": "frax",
  "susn-noon": "noon-capital",
  "susde-ethena": "ethena",
  "wsrusd-reservoir": "reservoir-protocol",
  // Wave 3B Tier-1 onchain readers whose venues have independent reviews above.
  "aa-falconx-mev-capital": "pareto-credit",
  "syusd-aegis": "aegis-yusd",
  "autousd-auto-finance": "autofinance",
  "cusdo-openeden": "openeden-usdo",
  "fxsave-f-x-protocol": "fx-protocol",
  "siusd-infinifi": "infinifi",
  "fliteusd-fluid": "fluid-lite",
};

function isYieldRiskConfigProtocol(value: string): value is YieldRiskConfigProtocol {
  return Object.prototype.hasOwnProperty.call(YIELD_RISK_CONFIG, value);
}

function normalizeYieldRiskConfigProtocol(venueProtocol: string | null | undefined): YieldRiskConfigProtocol | null {
  if (typeof venueProtocol !== "string") return null;
  const normalized = venueProtocol.trim().toLowerCase();
  if (!normalized) return null;
  if (isYieldRiskConfigProtocol(normalized)) return normalized;
  return YIELD_RISK_CONFIG_PROTOCOL_ALIASES[normalized] ?? null;
}

export function resolveReviewedYieldRiskConfig(venueProtocol: string | null | undefined): YieldRiskConfigEntry | null {
  const protocol = normalizeYieldRiskConfigProtocol(venueProtocol);
  return protocol == null ? null : YIELD_RISK_CONFIG[protocol];
}

/**
 * Reviewer-set cross-venue dependency concentration, keyed by stablecoin id
 * (yield v8.292). Captures the risk that per-venue tiering structurally misses —
 * e.g. a vault whose strategy legs all sit behind one governance ecosystem, the
 * single risk Yearn's own yvUSDC report flags as dominant. Not auto-derived:
 * only set where the concentration is documented, so missing entries stay
 * neutral. See the source-risk section of `docs/yield-intelligence.md`.
 */
export const YIELD_DEPENDENCY_CONCENTRATION: Record<string, YieldDependencyConcentration> = {
  // The former near-total Sky allocation has diversified; retain its identity
  // as the largest ecosystem without a concentration penalty.
  "yvusdc-yearn": {
    ecosystem: "Sky",
    severity: "low",
    note: "Sky remains the largest funded ecosystem without regaining the former near-total dominance. 2026-12-07 re-review: pinned Ethereum reads at block 26575256-26575260 and Yearn Kong GraphQL confirm $17.52M fully deployed (totalIdle 0) split 53.9% Sky (USDC to yvUSDS-1 Depositor, $9.44M, in default queue), 34.7% Cap (stcUSD/USDC Pawn Broker Market, $6.09M, outside default queue) and 11.4% infiniFi (Flex siUSD/USDC Lender, $1.99M, outside default queue); severity remains low.",
    reviewedAt: "2026-12-07",
  },
  "yvusd-yearn": {
    ecosystem: "Sky",
    severity: "medium",
    note: "Sky ecosystem strategies account for roughly two-thirds of funded vault debt and over 85% of immediate default-queue withdrawal capacity. 2026-12-21 review: pinned Ethereum reads at block 26679224 confirm $12.20M totalAssets/totalDebt (totalIdle 0) split 67.6% Sky (USDC to yvUSDS-1 Depositor, $8.25M, queue #1), 11.1% Morpho (Yearn OG USDC Compounder, $1.35M, queue #5), 7.7% Katana cross-chain yvUSDC ($0.94M, off-queue), 7.6% infiniFi Flex siUSD looper ($0.92M, off-queue), 5.5% Pendle PT-USD3-15JUL2027 ($0.67M, off-queue), and 0.6% Cap Flex stcUSD looper ($0.07M, off-queue); severity set to medium.",
    reviewedAt: "2026-12-21",
  },
  // Informational (severity low = no added penalty): single-curator MetaMorpho
  // vaults whose apparent market-level diversification is bounded by one curator +
  // the Morpho protocol. Morpho protocol risk is already priced by the medium
  // venue tier, so this surfaces the curator coupling without double-counting.
  "gtusdc-gauntlet": {
    ecosystem: "Morpho (Gauntlet)",
    severity: "low",
    note: "All exposure is Morpho Blue lending markets allocated by a single curator (Gauntlet); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Gauntlet curation (curator AUM $816.5M), Ethereum MetaMorpho V1 deposits of $15.12M (100% withdrawable at block 26572434) with a 7-day timelock, split 55.0% WBTC, 17.8% cbBTC, 16.3% wstETH, and 10.9% WETH across seven USDC markets.",
    reviewedAt: "2026-12-06",
  },
  "gtusdcp-gauntlet": {
    ecosystem: "Morpho (Gauntlet)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by a single curator (Gauntlet); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Gauntlet curation (curator AUM $816.5M) on the tracked Ethereum Vault V2 ($73.61M deposits, $32.07M liquidity, 7-day adapter/gate timelock), allocated 100% via MorphoMarketV1 across seven USDC markets (52.8% WBTC, 25.3% wstETH, 12.6% cbBTC, 9.3% WETH); separate non-fungible Base deployments are heavier in cbBTC.",
    reviewedAt: "2026-12-06",
  },
  "steakusdc-steakhouse": {
    ecosystem: "Morpho (Steakhouse)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by a single curator (Steakhouse); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Steakhouse Financial curation (curator AUM $1.99B) on Ethereum Vault V2 ($88.57M deposits, $43.71M liquidity, 7-day adapter/gate timelock), allocated 100% via MorphoMarketV1 across nine USDC markets (54.3% cbBTC, 28.8% WBTC, 8.3% wstETH, 5.8% weETH, 2.8% WETH).",
    reviewedAt: "2026-12-06",
  },
  "bbqusdc-steakhouse": {
    ecosystem: "Morpho (Steakhouse Smokehouse)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by Steakhouse's Smokehouse curator line; apparent market diversification is bounded by one curator. The higher-risk collateral mix is carried in stablecoin reserve metadata while Morpho protocol risk is already priced by the venue tier. 2026-12-06 re-review: Morpho API confirms Steakhouse curation on Ethereum MetaMorpho V1 ($9.79M deposits, $8.08M withdrawable at block 26572434, 3-day timelock), allocated across three credit/RWA collateral families without single-issuer dominance: 35.0% Re Protocol (PT-reUSD and reUSD), 33.0% mF-ONE, and 32.0% FalconX-linked markets (wFalconX and AA_FalconXUSDC).",
    reviewedAt: "2026-12-06",
  },
  "steakusdt-steakhouse": {
    ecosystem: "Morpho (Steakhouse)",
    severity: "low",
    note: "All exposure is Morpho lending markets allocated by a single curator (Steakhouse); apparent market diversification is bounded by one curator. Morpho protocol risk is already priced by the venue tier, so this is surfaced without an added penalty. 2026-12-06 re-review: Morpho API confirms Steakhouse Financial curation (curator AUM $1.99B) on Ethereum Vault V2 ($58.83M deposits, $12.78M liquidity, 7-day adapter/gate timelock), allocated 100% via MorphoMarketV1 across eight USDT markets (45.8% wstETH, 24.2% weETH, 14.6% WBTC, 14.4% cbBTC, 1.0% XAUt).",
    reviewedAt: "2026-12-06",
  },
  // Maple-managed delegate/strategy concentration is already priced by the venue
  // score; keep it informational rather than charging the same exposure twice.
  "syrupusdc-maple": {
    ecosystem: "Maple (Pool Delegate)",
    severity: "low",
    note: "syrupUSDC depends on Maple-managed delegates for underwriting, allocations and redemption processing; the medium maple venue tier already prices that control. 2026-12-07 re-review: pinned Ethereum read at block 26575251 confirms syrupUSDC totalAssets of $598.7M under Maple's shared-strategy framework (Pool Delegates, Strategy Delegates and Operational Admin retaining discretionary impairment and redemption processing). Concentration remains informational without an added penalty.",
    reviewedAt: "2026-12-07",
  },
  "syrupusdt-maple": {
    ecosystem: "Maple (Pool Delegate)",
    severity: "low",
    note: "syrupUSDT shares Maple-managed delegate, underwriting and redemption infrastructure with syrupUSDC; the medium maple venue tier already prices that control. 2026-12-07 re-review: pinned Ethereum read at block 26575251 confirms syrupUSDT totalAssets of $210.6M under Maple's shared-strategy delegate and redemption architecture. Separate loan books do not diversify Maple's operational control; concentration remains informational without an added penalty.",
    reviewedAt: "2026-12-07",
  },
};

export function resolveDependencyConcentration(
  stablecoinId: string | null | undefined,
): YieldDependencyConcentration | null {
  if (typeof stablecoinId !== "string") return null;
  return YIELD_DEPENDENCY_CONCENTRATION[stablecoinId] ?? null;
}

/** Quarterly review bound for venue-risk and dependency-concentration evidence (yield v8.292). */
export const VENUE_RISK_SCORE_MAX_AGE_DAYS = 90;

export interface StaleVenueRiskScore<K extends string = string> {
  protocol: K;
  reviewedAt: string;
  ageDays: number;
  confidence: YieldRiskConfigEntry["confidence"];
}

/** Minimal reviewed-entry shape the staleness calculation reads. */
export interface ReviewedVenueRiskEntry {
  reviewedAt: string;
  confidence?: YieldRiskConfigEntry["confidence"];
}

/**
 * Pure staleness calculation over explicitly supplied entries: ages each
 * `reviewedAt` (a `YYYY-MM-DD` date parsed as UTC midnight) against `nowMs` and
 * returns the entries strictly older than `maxAgeDays`, most-stale first.
 * Invalid calendar dates are rejected. Reviews after a historical cutoff are not yet due.
 */
export function findStaleVenueRiskScoresByEntries<K extends string>(
  entries: Readonly<Record<K, ReviewedVenueRiskEntry>>,
  nowMs: number,
  maxAgeDays: number = VENUE_RISK_SCORE_MAX_AGE_DAYS,
): StaleVenueRiskScore<K>[] {
  const stale: StaleVenueRiskScore<K>[] = [];
  for (const protocol of Object.keys(entries) as K[]) {
    const entry = entries[protocol];
    if (!isValidIsoDateOnly(entry.reviewedAt)) throw new Error(`Invalid review date for ${protocol}`);
    const reviewedMs = Date.parse(`${entry.reviewedAt}T00:00:00Z`);
    if (reviewedMs > nowMs) continue;
    const ageDays = Math.floor((nowMs - reviewedMs) / 86_400_000);
    if (ageDays > maxAgeDays) {
      stale.push({ protocol, reviewedAt: entry.reviewedAt, ageDays, confidence: entry.confidence });
    }
  }
  return stale.sort((a, b) => b.ageDays - a.ageDays);
}

/**
 * Venue-risk and dependency-concentration scores encode point-in-time facts
 * (audit counts, governance events, TVL) and rot. Returns entries whose
 * `reviewedAt` is older than `maxAgeDays` so the monthly yield-coverage audit
 * can queue them for quarterly re-verification.
 */
export function findStaleVenueRiskScores(
  nowMs: number,
  maxAgeDays: number = VENUE_RISK_SCORE_MAX_AGE_DAYS,
): StaleVenueRiskScore[] {
  return [
    ...findStaleVenueRiskScoresByEntries(YIELD_RISK_CONFIG, nowMs, maxAgeDays),
    ...findStaleVenueRiskScoresByEntries(YIELD_DEPENDENCY_CONCENTRATION, nowMs, maxAgeDays),
  ].sort((a, b) => b.ageDays - a.ageDays);
}
