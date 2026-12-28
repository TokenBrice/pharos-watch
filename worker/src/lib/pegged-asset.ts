import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import type { ListingClass } from "@shared/types/stablecoin-taxonomy";
import type { NominalPriceReference, PriceCheck, PriceConfidence, PriceDerivation, PriceObservedAtMode, PricePublicationReason, PriceSourceConfidenceProfile } from "@shared/types/price";
import { chainSupplyReconciles } from "@shared/lib/chains/circulating";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { chainSplitRowsSha256 } from "@shared/lib/safety-score-v9/economic-partition";
import { matchesNativePartitionLineage, NativeChainPartitionProvenanceSchema } from "@shared/types/supply";
import type { StablecoinData, SupplyChainGuardProvenance, SupplyGapFillProvenance, SupplyMissingLegsProvenance, SupplyRestoreMode, SupplyUnavailableReason } from "@shared/types/supply";
import type { SupplyChangeBaselines } from "@shared/lib/supply";
import type { DefiLlamaListFillDefaultQuote } from "@shared/lib/pricing-source-policy";
import type { SfraxStockPerimeterObservation } from "@shared/types/sfrax-supply";

// Price-enrichment asset shape shared by the sync-stablecoins cron passes and
// the worker/src/lib authoritative price sources (lib must not import cron).
export const pendingCarriedSupplyBaselines = Symbol("pending-carried-supply-baselines");
export const producerSupplyBaselines = Symbol("producer-supply-baselines");
// Only a check performed by this producer can accompany a publication. The
// symbol cannot come from intake JSON, an earlier publication or price_cache.
export const pendingPriceChecks = Symbol("pending-price-checks");

export interface PeggedAsset extends Pick<StablecoinData, "chainPartition" | "nativeChainPartition" | "circulatingNative" | "valuationPriceUsd" | "valuationObservedAtSec" |
  "priceQuoteBasis" | "upstreamKeys" | "pricePoolKeys" | "independentMarketMark" | "commodityEntitlement" | "parityQuoteUnit" | "supplyObservedAtKind"> {
  id: string;
  name: string;
  symbol: string;
  address?: string;
  geckoId?: string;
  /** Snake-case alias for geckoId as returned by the DL stablecoins API. Normalized by hydrateGeckoIdAliases. */
  gecko_id?: string;
  cmcSlug?: string;
  navToken?: boolean;
  commodityOunces?: number;
  price?: number | null;
  priceSource?: string;
  priceConfidence?: PriceConfidence | null;
  /** Set only when open confirmed depeg continuity admitted a `low`-confidence display price. */
  pricePublicationReason?: PricePublicationReason;
  priceUpdatedAt?: number | null;
  priceObservedAt?: number | null;
  priceObservedAtMode?: PriceObservedAtMode | null;
  /** Transient intake marker: this list price is the response's fill default, not an observation. Cleared when a different quote is accepted. */
  priceListFillDefault?: DefiLlamaListFillDefaultQuote;
  /** This run's nominal par reference (CR-43); separate from the observed price. */
  nominalPriceReference?: NominalPriceReference;
  /** Parent derivation of the current quote; stamped and cleared with that quote only. */
  priceDerivation?: PriceDerivation;
  priceSyncedAt?: number | null;
  [pendingPriceChecks]?: {
    syncedAt: number;
    price: number;
    source: string;
    observedAt: number;
    checks: PriceCheck[];
  };
  priceSelectedSource?: string | null;
  supplySource?: string;
  supplyObservedAt?: number | null;
  supplyChangeBaselines?: SupplyChangeBaselines;
  [pendingCarriedSupplyBaselines]?: SupplyChangeBaselines;
  [producerSupplyBaselines]?: SupplyChangeBaselines | null;
  supplyRestored?: boolean;
  /** Set only by the DefiLlama-outage fallback; routine main-path carries stay unmarked. */
  supplyRestoreMode?: SupplyRestoreMode;
  supplyUnavailableReason?: SupplyUnavailableReason;
  supplyPerimeter?: SfraxStockPerimeterObservation;
  /** DEC-01 provenance when the aggregate was raised by the bounded CoinGecko gap-fill. */
  supplyGapFill?: SupplyGapFillProvenance;
  supplyChainGuard?: SupplyChainGuardProvenance;
  supplyMissingLegs?: SupplyMissingLegsProvenance;
  pegType?: string;
  pegMechanism?: string;
  listingClass?: ListingClass | null;
  circulating?: Record<string, number>;
  circulatingPrevDay?: Record<string, number> | null;
  circulatingPrevWeek?: Record<string, number> | null;
  circulatingPrevMonth?: Record<string, number> | null;
  chains?: string[];
  contracts?: ContractDeployment[];
  chainCirculating?: Record<string, Record<string, unknown>>;
  consensusSources?: string[];
  agreeSources?: string[];
  priceSourceConfidenceProfile?: PriceSourceConfidenceProfile | null;
  frozen?: boolean;
  frozenAt?: string;
}

/** Previous-cache reads can bypass list decoding. Validate the original packet before changing its carry state. */
export function readNativeChainPartition(asset: Pick<PeggedAsset,
  "chainPartition" | "nativeChainPartition" | "supplySource" | "supplyObservedAt" | "supplyRestored" |
  "supplyUnavailableReason" | "supplyGapFill" | "circulating" | "chainCirculating"
>) {
  const proof = NativeChainPartitionProvenanceSchema.safeParse(asset.nativeChainPartition);
  if (!proof.success || !matchesNativePartitionLineage(asset) ||
      proof.data.onchainUsd !== getCirculatingRawOrNull(asset)) return null;
  const rows: Record<string, { current: number }> = {};
  let total = 0;
  for (const [label, row] of Object.entries(asset.chainCirculating ?? {})) {
    const current = row?.current;
    if (typeof current !== "number" || !Number.isFinite(current) || current < 0) return null;
    rows[label] = { current };
    total += current;
  }
  return total > 0 && chainSupplyReconciles(total, proof.data.onchainUsd) &&
    chainSplitRowsSha256(rows) === proof.data.chainRowsSha256 ? proof.data : null;
}
