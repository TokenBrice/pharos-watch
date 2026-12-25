import type {
  YieldType,
} from "@shared/types/yield-vocabulary";
import type {
  YieldBenchmarkKey,
  YieldSourceRisk,
} from "@shared/types/yield";

export interface DlPool {
  pool: string;
  chain: string;
  project: string;
  symbol: string;
  poolMeta?: string | null;
  tvlUsd: number;
  apy: number;
  apyBase: number | null;
  apyReward: number | null;
  apyMean30d: number;
  stablecoin: boolean;
  exposure: string;
  underlyingTokens: string[] | null;
}

export interface ResolvedYield {
  /** Anchor-only observations retain the durable seed shape, not measured APY. */
  observationKind?: "anchor-only";
  currentApy: number;
  apyBase: number | null;
  apyReward: number | null;
  sourcePool: string | null;
  sourceTvlUsd: number | null;
  /** The vault's own TVL read failed, so `sourceTvlUsd` is the pinned pool's and supports no change against the vault's earlier size. */
  sourceTvlFromPool?: true;
  /** Set when `sourceTvlUsd` is the coin's published supply on all chains, not a venue's size. */
  sourceTvlBasis?: "coin-supply";
  /** 30-day return the provider measured itself; wins over any figure derived from this row's history. */
  providerApy30d?: number;
  dataSource: "onchain" | "defillama" | "defillama-auto" | "price-derived" | "rate-derived" | "protocol-api";
  exchangeRate: number | null;
  sourceKey: string;
  yieldSource?: string;
  yieldType?: YieldType;
  project?: string;
  chain?: string | null;
  sourceObservedAt?: number | null;
  sourceFetchedAt?: number | null;
  returnDenomination?: string;
  /** Explicit return horizon in days when a fallback anchor (e.g. 30d) supersedes the nominal 7d window. */
  returnWindowDays?: number;
  comparisonAnchorObservedAt?: number | null;
  sourceRisk?: YieldSourceRisk | null;
  /** Explicit venue for the row; first input to `resolveYieldVenueProtocol`. */
  venueProtocol?: string | null;
  benchmarkOverrideKey?: YieldBenchmarkKey | null;
}

export interface ResolvedYieldCandidate {
  stablecoinId?: string;
  symbol: string;
  chain?: string | null;
  address?: string | null;
  yield: ResolvedYield;
}

export interface ResolvedYieldEntry {
  id: string;
  symbol: string;
  yield: ResolvedYield | null;
}

export interface SafetyScoreSnapshot {
  score: number;
  grade: string;
}

export interface YieldEnvelopeRejection {
  stablecoinId: string;
  symbol: string;
  sourceKey: string;
  computedApy: number | null;
  rejectionReason?: string;
  exchangeRate: number;
  previousExchangeRate: number;
  anchorObservedAt: number;
  actualDays: number;
}

export interface YieldResolutionResult {
  resolved: ResolvedYieldEntry[];
  tier1PrevRates: Map<string, number | null>;
  envelopeRejections: YieldEnvelopeRejection[];
}
