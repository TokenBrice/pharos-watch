import type { FluidSwapStatus } from "@shared/types/dex-liquidity";
import type { DexExecutionCapabilityGate } from "@shared/types/dex-execution";

export interface DexApiPoolToken {
  address: string;
  symbol: string;
  decimals: number;
  /** Per-token USD price when available (Balancer provides this via balanceUSD/balance). */
  priceUsd?: number | null;
  /** A current tracked stablecoin dependency required to convert a token quote
   * into USD. No peg-reference fallback is permitted when this is present. */
  priceUsdDependency?: {
    stablecoinId: string;
    multiplier: number;
  };
  /** Optional target pool weight for protocols like Balancer weighted pools. */
  weight?: number | null;
  /**
   * Rate-provider price rate for Balancer stable-math pools (scaled balance =
   * balance * priceRate). 1.0 for plain tokens; null when the source omits it.
   */
  priceRate?: number | null;
}

export interface DexApiPool {
  source:
    | "fluid"
    | "balancer"
    | "raydium"
    | "orca"
    | "meteora"
    | "stonfi"
    | "dedust"
    | "pancakeswap"
    | "aerodrome-slipstream"
    | "aero-slipstream"
    | "aero-basic"
    | "uniswap-v3-shadow";
  chain: string;
  poolAddress: string;
  /** Factory verified during the original pool capture. */
  factoryAddress?: string;
  poolType: string;
  tokens: DexApiPoolToken[];
  /** Raw pool spot price: token[1] received per 1 token[0]. Used for price inversion logic. */
  price: number | null;
  /** Original clock for direct USD prices, independent of a pool ratio. */
  priceObservedAt?: number | null;
  /** Original observation time of the ratio/price dependency, only set by a verified capture. */
  ratioObservedAtSec?: number;
  /** Local provider request start, not evidence of when a ratio was observed. */
  readStartedAtSec?: number;
  tvlUsd: number;
  /** Independently capped value or fully valued dust. Keep its exact identity even at zero. */
  valueBounded?: true;
  /** Every nonzero reserve has an independent price. Measured zero balances need no price. */
  reservesConclusivelyValued?: true;
  /** Sum of independently priced reserves when `reservesConclusivelyValued` is set. */
  conclusiveReserveUsd?: number;
  /** Set only by capDirectApiPoolValues after it values concrete token balances. */
  reserveVerified?: true;
  /** Provider 24h USD volume; null when the source publishes none (pool-state-only sources). */
  volume24hUsd: number | null;
  /** Optional provider 7d USD volume when published alongside 24h volume; null when absent. */
  volume7dUsd?: number | null;
  /** End of the 24h volume window when the source states it; replaces the run's fetch clock. */
  volumeObservedAtSec?: number;
  /** Independent week clock, when supplied. Explicit null is unknown. */
  volume7dObservedAtSec?: number | null;
  feeRate: number | null;
  /** Concentrated-liquidity tick spacing when the source exposes it directly. */
  tickSpacing?: number;
  balances: number[] | null;
  /** True only when balances are normalized native-token amounts rather than integer base units. */
  balancesNormalized?: boolean;
  /** Optional per-token raw 24h volumes in native token units. */
  tokenVolumes24h?: number[] | null;
  /**
   * Stable-math amplification in the source contract convention (Ann = amp * n),
   * as reported by the source API. Only set for genuine stableswap pool types on
   * hook-free pools with reviewed rate providers; consumers convert to the plain
   * paper convention before simulation.
   */
  amp?: number | null;
  /** Reviewed exact-family failure that must survive direct-API shaping. */
  executionCapabilityGate?: DexExecutionCapabilityGate;
}

export type DexPaginationPersistenceErrorClass =
  | "not-configured"
  | "write-failed";

export interface DexPaginationPersistenceSummary {
  attempts: number;
  written: number;
  failures: Array<{
    sourceKey: string;
    errorClass: DexPaginationPersistenceErrorClass;
  }>;
}

export interface FluidPoolTokenMeta {
  token0Address: string;
  token1Address: string;
  token0Symbol: string;
  token1Symbol: string;
  token0Decimals: number;
  token1Decimals: number;
}

export interface DexApiPricingOnlyInvalidation {
  source: DexApiPool["source"];
  chain: string;
  poolAddress: `0x${string}`;
  tokenAddresses: readonly [string, string];
}

export interface DexApiFetchResult {
  pools: DexApiPool[];
  /** Confirmed on-chain pool disqualifications or verified sub-floor drops for pricing-only catalog eviction. */
  confirmedPricingOnlyInvalidations?: DexApiPricingOnlyInvalidation[];
  fluidSwapStatuses?: Map<string, { observation: FluidSwapStatus; fingerprint: string | null }>;
  fluidTokenMetaByPool?: Map<string, FluidPoolTokenMeta>;
  ok: boolean;
  degraded: boolean;
  errors: string[];
  warnings?: string[];
  /** Physical identities read before economic/token admission; unknown scopes cannot veto absence. */
  physicalPoolCensus?: {
    exactPoolKeys: string[];
    incompleteChains: string[];
  };
  /**
   * Chains whose capture failed inside an otherwise usable source, e.g. `["bsc"]`
   * for PancakeSwap when only BSC throws. Phase telemetry turns each entry into a
   * chain-scoped degraded source (`pancakeswap-api:bsc`) so a partially failed
   * source stops hiding behind a source-level flag.
   */
  degradedChains?: string[];
  pagination?: {
    state: "complete" | "partial";
    headRefreshed: boolean;
    pagesFetched: number;
    cursor: string | null;
    cycleCompleted: boolean;
    cursorPersistence?: DexPaginationPersistenceSummary;
  };
}

export type FluidSwapStatusIndex = NonNullable<DexApiFetchResult["fluidSwapStatuses"]>;
