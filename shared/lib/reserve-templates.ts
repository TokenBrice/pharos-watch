import type {
  ReserveDisplayBadgeView,
  LiveReserveSnapshotMetadata,
  ReserveProvenanceView,
  ReservePresentationMode,
  ReserveSyncStateView,
} from "../types/live-reserves";
import {
  RESERVE_REVIEW_PCT_TOLERANCE,
  type ReserveSlice,
} from "../types/reserves";
import type {
  StablecoinMeta,
} from "../types/stablecoin-meta-schemas";

export interface ReserveResult {
  reserves: ReserveSlice[];
  estimated: boolean; // true if using template, false if manually curated
  mode: ReservePresentationMode;
  /** Unix seconds. Present when reserves came from a live sync (not static). */
  liveAt?: number;
  /** Adapter key. Present when reserves came from a live sync. */
  source?: string;
  /** Human-readable URL to link to. Present when reserves came from a live sync. */
  displayUrl?: string;
  /** Adapter-emitted evidence URLs for the authoritative live snapshot. */
  evidenceUrls?: string[];
  /** User-facing badge semantics for authoritative live reserve snapshots. */
  displayBadge?: ReserveDisplayBadgeView;
  /** Adapter-level metadata for authoritative live reserve snapshots. */
  metadata?: LiveReserveSnapshotMetadata;
  /** Evidence-quality metadata for live reserve snapshots. */
  provenance?: ReserveProvenanceView;
  /** Sync-state metadata for live-enabled reserve feeds. */
  sync?: ReserveSyncStateView;
}

const TEMPLATES: Record<string, ReserveSlice[]> = {
  "rwa-centralized": [
    { name: "U.S. Treasuries / Gov Securities", pct: 70, risk: "very-low" },
    { name: "Cash & Bank Deposits", pct: 20, risk: "very-low" },
    { name: "Other Reserves", pct: 10, risk: "low" },
  ],
  "rwa-centralized-dependent": [
    { name: "Tokenized Treasuries / RWA", pct: 50, risk: "very-low" },
    { name: "Stablecoin Reserves (USDC/USDT)", pct: 35, risk: "low" },
    { name: "Other Assets", pct: 15, risk: "low" },
  ],
  "crypto-centralized": [
    { name: "Stablecoins (USDC/USDT)", pct: 40, risk: "low" },
    { name: "BTC / ETH Positions", pct: 40, risk: "medium" },
    { name: "Other Crypto", pct: 20, risk: "high" },
  ],
  "crypto-centralized-dependent": [
    { name: "ETH / LSTs", pct: 35, risk: "low" },
    { name: "Stablecoin Collateral", pct: 30, risk: "low" },
    { name: "BTC / wBTC", pct: 15, risk: "medium" },
    { name: "Other Vaults / Assets", pct: 20, risk: "high" },
  ],
  "crypto-centralized-dependent-rwa": [
    { name: "RWA (Treasuries / Tokenized)", pct: 40, risk: "very-low" },
    { name: "Stablecoin PSM", pct: 30, risk: "low" },
    { name: "ETH / LSTs", pct: 20, risk: "low" },
    { name: "Other Vaults", pct: 10, risk: "high" },
  ],
  "crypto-centralized-dependent-exotic": [
    { name: "Delta-Neutral Positions (CEX)", pct: 50, risk: "high" },
    { name: "Stablecoins (USDC/USDT)", pct: 25, risk: "low" },
    { name: "Volatile Crypto", pct: 25, risk: "high" },
  ],
  "crypto-decentralized": [
    { name: "ETH / LSTs", pct: 80, risk: "low" },
    { name: "Other On-Chain Collateral", pct: 20, risk: "high" },
  ],
  algorithmic: [
    { name: "Protocol-Owned Reserves", pct: 50, risk: "high" },
    { name: "Algorithmic Stabilization", pct: 50, risk: "very-high" },
  ],
  "commodity-gold": [
    { name: "Physical Gold Bullion", pct: 95, risk: "very-low" },
    { name: "Cash / Operational", pct: 5, risk: "very-low" },
  ],
  "commodity-silver": [
    { name: "Physical Silver Bullion", pct: 95, risk: "very-low" },
    { name: "Cash / Operational", pct: 5, risk: "very-low" },
  ],
};

function templateKey(coin: ReserveTemplateCoinMeta): string | null {
  const { backing, pegCurrency, governance } = coin.flags;

  if (pegCurrency === "GOLD") return "commodity-gold";
  if (pegCurrency === "SILVER") return "commodity-silver";

  if (backing === "algorithmic") return "algorithmic";

  const base = `${backing === "rwa-backed" ? "rwa" : "crypto"}-${governance}`;

  if (base === "crypto-centralized-dependent" && coin.collateralQuality) {
    const refined = `${base}-${coin.collateralQuality}`;
    if (TEMPLATES[refined]) return refined;
  }

  return TEMPLATES[base] ? base : null;
}

/** Minimal coin shape needed for reserve resolution; satisfied by both the fat and client registries. */
export type ReserveTemplateCoinMeta = Pick<StablecoinMeta, "reserves" | "flags" | "collateralQuality">
  & Partial<Pick<StablecoinMeta, "id">>
  & { reserveReview?: Pick<NonNullable<StablecoinMeta["reserveReview"]>, "nonLinkDispositions"> };

const TEMPLATE_SUPPRESSED_IDS = new Set([
  // Pareto discloses a FalconX private-credit facility, not a percentage reserve composition.
  "aa-falconx-mev-capital",
]);

/**
 * Returns reserve composition for a coin.
 * Uses manually curated data if available, otherwise falls back to a
 * category-based template derived from the coin's classification flags.
 */
export function getReserves(coin: ReserveTemplateCoinMeta): ReserveResult | null {
  if (coin.reserves && coin.reserves.length > 0) {
    const dispositions = coin.reserveReview?.nonLinkDispositions;
    const reserves = dispositions?.some(row => row.ownLiability)
      ? coin.reserves.map((slice, index) => dispositions.some(row =>
          row.ownLiability && row.reserveIndex === index && row.reserveName === slice.name &&
          Math.abs(row.pct - slice.pct) <= RESERVE_REVIEW_PCT_TOLERANCE)
        ? { ...slice, name: `Self-referential claim (${slice.name})` }
        : slice)
      : coin.reserves;
    return { reserves, estimated: false, mode: "curated-fallback" };
  }

  if (coin.id && TEMPLATE_SUPPRESSED_IDS.has(coin.id)) return null;

  const key = templateKey(coin);
  if (!key) return null;

  return { reserves: TEMPLATES[key], estimated: true, mode: "template-fallback" };
}
