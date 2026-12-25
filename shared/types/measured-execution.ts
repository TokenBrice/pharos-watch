import { z } from "zod";

import {
  acceptedExitRouteCostBpsAtBound,
  acceptedExitRouteCostVerdict,
  ExitRouteCapacityPointSchema,
  ExitRouteObservationHistorySchema,
} from "./exit-route";
import { canonicalExitRouteScopedId } from "./exit-route-identity";
import { FxSourceCadenceSchema } from "./fx-reference";
import type { SolanaDexNativePoint } from "./solana-dex-bank";

// Pure scopes let bundlers omit unused schema graphs, including nested Zod
// constructor arguments; annotating only the outer call leaves those allocated.

export const DEX_MEASURED_EXECUTION_SCHEMA_VERSION = "dex-measured-execution-v1" as const;
export const DEX_MEASURED_TARGET_SCHEMA_VERSION = "dex-measured-target-v1" as const;
export const DEX_MEASURED_MAX_COST_BPS = 200;
export const DEX_MEASURED_MAX_FAVORABLE_OUTPUT_RATIO = 1.02;
const DEX_MEASURED_MARGINAL_NOTIONAL_USD = 1_000;
export const DEX_MEASURED_CAPACITY_NOTIONALS_USD = [100_000, 1_000_000, 10_000_000, 25_000_000] as const;
// Keep the reviewed three-hour measured-history bound while score-bearing
// liquidity publishes hourly at :16. Healthy :46 captures see the :05 quote
// cohort at roughly 41 minutes old; one missed hourly publication adds an hour.
// The former two-hour publication cadence delayed recovery after quote outages
// and did not guarantee survival of one missed full publication within 3h.
// Faster publication admits recovered evidence without extending its validity.
export const DEX_MEASURED_FRESHNESS_MAX_SEC = 3 * 60 * 60;

/** Diagnostic-only native reader vocabulary, separate from EVM profiles and score gates. */
export interface DexNativeExecutionDiagnostic {
  profileId: "orca-whirlpool-exact-v1" | "raydium-clmm-exact-v1";
  status: "current" | "missing" | "stale" | "failed" | "unavailable";
  reason: string;
  generationId: string | null;
  sourceGenerationId: string | null;
  publishedAt: number | null;
  freshnessMaxSec: number;
  scoreEligible: false;
  quotes: Array<{
    targetId: string;
    stablecoinId: string;
    poolAddress: string;
    slot: number | null;
    status: "current" | "stale" | "failed" | "unavailable";
    reason: string;
    points: SolanaDexNativePoint[];
  }>;
}
const DEX_MEASURED_MATURE_SUCCESSFUL_CYCLE_COUNT = 2;

const CanonicalEvmAddressSchema = /* @__PURE__ */ (() => z.string().regex(/^0x[a-f0-9]{40}$/))();
const CanonicalBytes32Schema = /* @__PURE__ */ (() => z.string().regex(/^0x[a-f0-9]{64}$/))();

export const DEX_EXACT_QUOTE_ADAPTER_IDS = {
  quoterV2: "evm-quoter-v2",
  uniswapV4: "evm-uniswap-v4",
  fluidDex: "evm-fluid-dex",
  curveCryptoSwap: "evm-curve-cryptoswap",
  curveStableSwap: "evm-curve-stableswap",
  curveStableSwapNg: "evm-curve-stableswap-ng",
  curveComposite: "evm-curve-composite",
  evmV2: "evm-v2-reserve-exact",
  solanaClmm: "solana-clmm",
  suiClmm: "sui-clmm",
  solanaDlmm: "solana-dlmm",
} as const;

export type DexExactQuoteAdapterId =
  (typeof DEX_EXACT_QUOTE_ADAPTER_IDS)[keyof typeof DEX_EXACT_QUOTE_ADAPTER_IDS];

export interface DexRequestBudget {
  readonly maxRequests: number;
  readonly deadlineMs: number;
  readonly remainingRequests: number;
  tryConsume(count?: number): boolean;
}

export const DEX_MEASURED_ADAPTER_PROFILE_IDS = {
  fluidDex: "fluid-dex-resolver-estimate-swap-in-v1",
  curveStableSwap: "curve-stableswap-main-registry-get-dy-v1",
  curveStableSwapNg: "curve-stableswap-ng-factory-get-dy-v2",
  curveRateBearing: "curve-stableswap-ng-rate-bearing-get-dy-v1",
  curveMetapool: "curve-stableswap-ng-metapool-underlying-v1",
} as const;


export function getDexMeasuredExecutionFreshnessMaxSec(): number {
  return DEX_MEASURED_FRESHNESS_MAX_SEC;
}

const DexMeasuredExecutionMarketMarkSchema = /* @__PURE__ */ (() => z.object({
  stablecoinId: z.string().min(1),
  priceUsd: z.number().finite().positive(),
  source: z.string().trim().min(1).max(128),
  observedAtSec: z.number().int().positive(),
  observedAtMode: z.literal("upstream").optional(),
  corroboration: z.literal("multi-source").optional(),
  valuationPolicy: z.literal("independent-token-market-v1").optional(),
  fxReference: z.object({
    pegKey: z.string().trim().min(1).max(64),
    cadence: FxSourceCadenceSchema,
    mode: z.enum(["live", "cached"]).optional(),
    sourceDate: z.string().max(32).nullish(),
  }).optional(),
}))();

export const DexMeasuredExecutionObservationHistorySchema = /* @__PURE__ */ (() => ExitRouteObservationHistorySchema
  .extend({
    valuationObservations: z.array(z.object({
      quoteGenerationId: z.string().min(1).max(128),
      targetCapturedAt: z.number().int().nonnegative().optional(),
      quotedAt: z.number().int().nonnegative(),
      tokenIn: DexMeasuredExecutionMarketMarkSchema.optional(),
      tokenOut: DexMeasuredExecutionMarketMarkSchema.optional(),
    })).optional(),
  })
  .superRefine((history, ctx) => {
    if (history.conservativeCapacityCurve.length !== DEX_MEASURED_CAPACITY_NOTIONALS_USD.length) {
      ctx.addIssue({
        code: "custom",
        path: ["conservativeCapacityCurve"],
        message: `Measured observation history requires ${DEX_MEASURED_CAPACITY_NOTIONALS_USD.length} capacity points`,
      });
    }
  }))();
export type DexMeasuredExecutionObservationHistory = z.infer<
  typeof DexMeasuredExecutionObservationHistorySchema
>;

/** Quote-time marks are join evidence and do not belong to the public route history. */
export function toDexMeasuredExecutionPublicHistory(history: DexMeasuredExecutionObservationHistory) {
  const { valuationObservations: _valuationObservations, ...publicHistory } = history;
  return publicHistory;
}

export function isDexMeasuredExecutionObservationHistoryMature(
  history: DexMeasuredExecutionObservationHistory | null | undefined,
): boolean {
  return (history?.successfulObservationCount ?? 0) >= DEX_MEASURED_MATURE_SUCCESSFUL_CYCLE_COUNT;
}

const DexMeasuredExecutionTokenSchema = /* @__PURE__ */ (() => z.object({
  address: CanonicalEvmAddressSchema,
  symbol: z.string().min(1).max(64),
  decimals: z.number().int().min(0).max(255),
  referencePriceUsd: z.number().finite().positive(),
  trackedAssetId: z.string().min(1).optional(),
  marketMark: DexMeasuredExecutionMarketMarkSchema.optional(),
}))();

/**
 * Adapter-neutral description of one retained-pool execution direction. The
 * adapter profile id selects protocol-specific calldata outside this schema.
 */
export const DexMeasuredExecutionTargetSchema = /* @__PURE__ */ (() => z.object({
  schemaVersion: z.literal(DEX_MEASURED_TARGET_SCHEMA_VERSION),
  targetId: z.string().min(1).max(512),
  stablecoinId: z.string().min(1),
  adapterProfileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  protocol: z.string().min(1).max(64),
  chain: z.string().min(1).max(64),
  poolId: z.string().min(1).max(128),
  poolTokenAddresses: z.array(CanonicalEvmAddressSchema).min(2).max(8).optional(),
  tokenIn: DexMeasuredExecutionTokenSchema,
  tokenOut: DexMeasuredExecutionTokenSchema,
  feePips: z.number().int().min(0).max(1_000_000).optional(),
  tickSpacing: z.number().int().min(1).max(8_388_607).optional(),
  hookAddress: CanonicalEvmAddressSchema.optional(),
  retainedTvlUsd: z.number().finite().positive(),
  retainedPoolPriceUsd: z.number().finite().positive(),
  capturedAt: z.number().int().nonnegative(),
  /** Identity was carried; USD references were independently admitted this run. */
  carriedFromSnapshot: z.literal(true).optional(),
}))();
export type DexMeasuredExecutionTarget = z.infer<typeof DexMeasuredExecutionTargetSchema>;

/**
 * Same-block direct pool call that explains a quoter output of zero. Fluid only:
 * its resolver returns 0 for every inner failure.
 */
const DexMeasuredExecutionDirectZeroProofSchema = /* @__PURE__ */ (() => z.object({
  blockNumber: z.number().int().nonnegative(),
  blockHash: CanonicalBytes32Schema,
  target: CanonicalEvmAddressSchema,
  callData: z.string().regex(/^0x[0-9a-f]+$/),
  returnData: z.string().regex(/^0x[0-9a-f]+$/),
}))();
export type DexMeasuredExecutionDirectZeroProof = z.infer<typeof DexMeasuredExecutionDirectZeroProofSchema>;

const DexMeasuredExecutionQuotePointProofSchema = /* @__PURE__ */ (() => z.object({
  amountInRaw: z.string().regex(/^[1-9][0-9]*$/),
  amountOutRaw: z.string().regex(/^[0-9]+$/),
  callData: z.string().regex(/^0x[0-9a-f]+$/),
  returnData: z.string().regex(/^0x[0-9a-f]*$/),
  inputUsd: z.number().finite().positive(),
  outputUsd: z.number().finite().nonnegative(),
  costBps: z.number().finite().nonnegative(),
  passesCostBound: z.boolean(),
  /** A decoded Multicall inner failure at this exact input, not an RPC failure. */
  reverted: z.literal(true).optional(),
  directZeroProof: DexMeasuredExecutionDirectZeroProofSchema.optional(),
}))();
export type DexMeasuredExecutionQuotePointProof = z.infer<typeof DexMeasuredExecutionQuotePointProofSchema>;

const DexMeasuredExecutionPoolBindingProofSchema = /* @__PURE__ */ (() => z.object({
  factoryAddress: CanonicalEvmAddressSchema,
  factoryCodeHash: z.string().regex(/^0x[a-f0-9]{64}$/),
  resolvedPoolAddress: CanonicalEvmAddressSchema,
  callData: z.string().regex(/^0x[0-9a-f]+$/),
  returnData: z.string().regex(/^0x[0-9a-f]+$/),
}))();
export type DexMeasuredExecutionPoolBindingProof = z.infer<typeof DexMeasuredExecutionPoolBindingProofSchema>;

const DexMeasuredExecutionRegistryBindingProofSchema = /* @__PURE__ */ (() => z.object({
  registryAddress: CanonicalEvmAddressSchema,
  registryCodeHash: z.string().regex(/^0x[a-f0-9]{64}$/),
  registeredPoolAddress: CanonicalEvmAddressSchema,
  lpTokenAddress: CanonicalEvmAddressSchema,
  poolTokenAddresses: z.array(CanonicalEvmAddressSchema).min(2).max(8),
  lpTokenCallData: z.string().regex(/^0x[0-9a-f]+$/),
  lpTokenReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  registryCoinsCallData: z.string().regex(/^0x[0-9a-f]+$/),
  registryCoinsReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  poolCoinsProof: z.array(z.object({
    index: z.number().int().min(0).max(7),
    callData: z.string().regex(/^0x[0-9a-f]+$/),
    returnData: z.string().regex(/^0x[0-9a-f]+$/),
  })).min(2).max(8),
  tokenDecimalsProof: z.array(z.object({
    tokenAddress: CanonicalEvmAddressSchema,
    decimals: z.number().int().min(0).max(255),
    callData: z.string().regex(/^0x[0-9a-f]+$/),
    returnData: z.string().regex(/^0x[0-9a-f]+$/),
  })).min(2).max(8),
}))();
export type DexMeasuredExecutionRegistryBindingProof = z.infer<
  typeof DexMeasuredExecutionRegistryBindingProofSchema
>;

const DexMeasuredExecutionStableSwapNgFactoryBindingProofSchema = /* @__PURE__ */ (() => z.object({
  blockNumber: z.number().int().nonnegative(),
  blockHash: z.string().regex(/^0x[a-f0-9]{64}$/),
  blockCommitment: z.literal("finalized"),
  factoryAddress: CanonicalEvmAddressSchema,
  factoryCodeHash: z.string().regex(/^0x[a-f0-9]{64}$/),
  poolIndex: z.number().int().nonnegative(),
  registeredPoolAddress: CanonicalEvmAddressSchema,
  poolTokenAddresses: z.array(CanonicalEvmAddressSchema).length(2),
  poolListCallData: z.string().regex(/^0x[0-9a-f]+$/),
  poolListReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  factoryCoinsCallData: z.string().regex(/^0x[0-9a-f]+$/),
  factoryCoinsReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  poolCoinsProof: z.array(z.object({
    index: z.number().int().min(0).max(1),
    callData: z.string().regex(/^0x[0-9a-f]+$/),
    returnData: z.string().regex(/^0x[0-9a-f]+$/),
  })).length(2),
  tokenDecimalsProof: z.array(z.object({
    tokenAddress: CanonicalEvmAddressSchema,
    decimals: z.number().int().min(0).max(255),
    callData: z.string().regex(/^0x[0-9a-f]+$/),
    returnData: z.string().regex(/^0x[0-9a-f]+$/),
  })).length(2),
}))();
export type DexMeasuredExecutionStableSwapNgFactoryBindingProof = z.infer<
  typeof DexMeasuredExecutionStableSwapNgFactoryBindingProofSchema
>;

const DexMeasuredExecutionCurveCompositeProofSchema = /* @__PURE__ */ (() => z.object({
  blockNumber: z.number().int().nonnegative(),
  blockHash: CanonicalBytes32Schema,
  blockCommitment: z.literal("finalized"),
  factoryAddress: CanonicalEvmAddressSchema,
  factoryCodeHash: CanonicalBytes32Schema,
  poolIndex: z.number().int().nonnegative(),
  registeredPoolAddress: CanonicalEvmAddressSchema,
  poolCodeHash: CanonicalBytes32Schema,
  implementationAddress: CanonicalEvmAddressSchema,
  implementationCodeHash: CanonicalBytes32Schema,
  quoteFunction: z.enum(["get_dy", "get_dy_underlying"]),
  poolTokenAddresses: z.array(CanonicalEvmAddressSchema).length(2),
  executionTokenAddresses: z.array(CanonicalEvmAddressSchema).min(2).max(8),
  calls: z.array(z.object({
    role: z.string().regex(/^[a-z0-9-]{1,64}$/),
    target: CanonicalEvmAddressSchema,
    callData: z.string().regex(/^0x[0-9a-f]+$/),
    returnData: z.string().regex(/^0x[0-9a-f]+$/),
  })).min(5).max(32),
  rateProvider: z.object({
    kind: z.literal("erc4626"),
    tokenAddress: CanonicalEvmAddressSchema,
    providerAddress: CanonicalEvmAddressSchema,
    providerCodeHash: CanonicalBytes32Schema,
    underlyingAddress: CanonicalEvmAddressSchema,
    observedRate: z.string().regex(/^[1-9][0-9]*$/),
  }).optional(),
  metapool: z.object({
    basePoolAddress: CanonicalEvmAddressSchema,
    basePoolCodeHash: CanonicalBytes32Schema,
    basePoolTokenAddresses: z.array(CanonicalEvmAddressSchema).min(2).max(8),
  }).optional(),
}))();
export type DexMeasuredExecutionCurveCompositeProof = z.infer<
  typeof DexMeasuredExecutionCurveCompositeProofSchema
>;

const DexMeasuredExecutionUniswapV4PoolProofSchema = /* @__PURE__ */ (() => z.object({
  blockNumber: z.number().int().nonnegative(),
  blockHash: CanonicalBytes32Schema,
  poolId: CanonicalBytes32Schema,
  poolManagerAddress: CanonicalEvmAddressSchema,
  poolManagerCodeHash: CanonicalBytes32Schema,
  stateViewAddress: CanonicalEvmAddressSchema,
  stateViewCodeHash: CanonicalBytes32Schema,
  quoterPoolManagerCallData: z.string().regex(/^0x[0-9a-f]+$/),
  quoterPoolManagerReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  stateViewPoolManagerCallData: z.string().regex(/^0x[0-9a-f]+$/),
  stateViewPoolManagerReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  slot0CallData: z.string().regex(/^0x[0-9a-f]+$/),
  slot0ReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  liquidityCallData: z.string().regex(/^0x[0-9a-f]+$/),
  liquidityReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  sqrtPriceX96: z.string().regex(/^[1-9][0-9]*$/),
  tick: z.number().int().min(-8_388_608).max(8_388_607),
  protocolFee: z.number().int().min(0).max(0xffffff),
  lpFee: z.number().int().min(0).max(0xffffff),
  liquidity: z.string().regex(/^[1-9][0-9]*$/),
}))();
export type DexMeasuredExecutionUniswapV4PoolProof = z.infer<
  typeof DexMeasuredExecutionUniswapV4PoolProofSchema
>;

const DexMeasuredExecutionFluidDexPoolProofSchema = /* @__PURE__ */ (() => z.object({
  blockNumber: z.number().int().nonnegative(),
  blockHash: CanonicalBytes32Schema,
  dexId: z.number().int().positive(),
  poolAddress: CanonicalEvmAddressSchema,
  factoryAddress: CanonicalEvmAddressSchema,
  factoryCodeHash: CanonicalBytes32Schema,
  liquidityLayerAddress: CanonicalEvmAddressSchema,
  liquidityLayerCodeHash: CanonicalBytes32Schema,
  reservesResolverAddress: CanonicalEvmAddressSchema,
  reservesResolverCodeHash: CanonicalBytes32Schema,
  resolverFactoryCallData: z.string().regex(/^0x[0-9a-f]+$/),
  resolverFactoryReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  resolverLiquidityCallData: z.string().regex(/^0x[0-9a-f]+$/),
  resolverLiquidityReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  reservesResolverFactoryCallData: z.string().regex(/^0x[0-9a-f]+$/),
  reservesResolverFactoryReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  reservesResolverLiquidityCallData: z.string().regex(/^0x[0-9a-f]+$/),
  reservesResolverLiquidityReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  dexIdCallData: z.string().regex(/^0x[0-9a-f]+$/),
  dexIdReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  dexAddressCallData: z.string().regex(/^0x[0-9a-f]+$/),
  dexAddressReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  dexTokensCallData: z.string().regex(/^0x[0-9a-f]+$/),
  dexTokensReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  reservesAdjustedCallData: z.string().regex(/^0x[0-9a-f]+$/),
  reservesAdjustedReturnData: z.string().regex(/^0x[0-9a-f]+$/),
  outputWithdrawableLimitRaw: z.string().regex(/^[0-9]+$/),
  outputBorrowableLimitRaw: z.string().regex(/^[0-9]+$/),
  outputLiquidityLayerCapRaw: z.string().regex(/^[0-9]+$/),
  poolTokenAddresses: z.array(CanonicalEvmAddressSchema).length(2),
}))();
export type DexMeasuredExecutionFluidDexPoolProof = z.infer<
  typeof DexMeasuredExecutionFluidDexPoolProofSchema
>;

export const DexMeasuredExecutionProfileSchema = /* @__PURE__ */ (() => z.object({
  schemaVersion: z.literal(DEX_MEASURED_EXECUTION_SCHEMA_VERSION),
  kind: z.literal("measured-executable-depth"),
  targetId: z.string().min(1).max(512),
  targetGenerationId: z.string().min(1).max(128),
  quoteGenerationId: z.string().min(1).max(128),
  adapterProfileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  protocol: z.string().min(1).max(64),
  chain: z.string().min(1).max(64),
  poolId: z.string().min(1).max(128),
  poolTokenAddresses: z.array(CanonicalEvmAddressSchema).min(2).max(8).optional(),
  tokenIn: DexMeasuredExecutionTokenSchema,
  tokenOut: DexMeasuredExecutionTokenSchema,
  feePips: z.number().int().min(0).max(1_000_000).optional(),
  tickSpacing: z.number().int().min(1).max(8_388_607).optional(),
  hookAddress: CanonicalEvmAddressSchema.optional(),
  retainedTvlUsdAtQuote: z.number().finite().positive(),
  retainedPoolPriceUsdAtQuote: z.number().finite().positive(),
  quotedAt: z.number().int().nonnegative(),
  blockNumber: z.number().int().nonnegative(),
  blockHash: CanonicalBytes32Schema,
  executionEndpoint: z.object({
    address: CanonicalEvmAddressSchema,
    codeHash: z.string().regex(/^0x[a-f0-9]{64}$/),
  }),
  poolBindingProof: DexMeasuredExecutionPoolBindingProofSchema.optional(),
  registryBindingProof: DexMeasuredExecutionRegistryBindingProofSchema.optional(),
  stableSwapNgFactoryBindingProof: DexMeasuredExecutionStableSwapNgFactoryBindingProofSchema.optional(),
  curveCompositeProof: DexMeasuredExecutionCurveCompositeProofSchema.optional(),
  uniswapV4PoolProof: DexMeasuredExecutionUniswapV4PoolProofSchema.optional(),
  fluidDexPoolProof: DexMeasuredExecutionFluidDexPoolProofSchema.optional(),
  maxCostBps: z.literal(DEX_MEASURED_MAX_COST_BPS),
  marginalOutputRatio: z.number().finite().nonnegative(),
  capacityCurve: z.array(ExitRouteCapacityPointSchema).length(DEX_MEASURED_CAPACITY_NOTIONALS_USD.length),
  quoteProof: z.array(DexMeasuredExecutionQuotePointProofSchema).min(1).max(16),
}))();
export type DexMeasuredExecutionProfile = z.infer<typeof DexMeasuredExecutionProfileSchema>;

// Explicit picks keep future private proof fields out of the public wire shape.
const DexMeasuredExecutionPoolProvenanceSchema = /* @__PURE__ */ (() => DexMeasuredExecutionPoolBindingProofSchema.pick({
  factoryAddress: true,
  factoryCodeHash: true,
  resolvedPoolAddress: true,
}))();
const DexMeasuredExecutionRegistryProvenanceSchema = /* @__PURE__ */ (() => DexMeasuredExecutionRegistryBindingProofSchema.pick({
  registryAddress: true,
  registryCodeHash: true,
  registeredPoolAddress: true,
  lpTokenAddress: true,
  poolTokenAddresses: true,
}))();
const DexMeasuredExecutionStableSwapNgFactoryProvenanceSchema = /* @__PURE__ */ (() => DexMeasuredExecutionStableSwapNgFactoryBindingProofSchema.pick({
  blockNumber: true,
  blockHash: true,
  blockCommitment: true,
  factoryAddress: true,
  factoryCodeHash: true,
  poolIndex: true,
  registeredPoolAddress: true,
  poolTokenAddresses: true,
}))();
const DexMeasuredExecutionUniswapV4PoolProvenanceSchema = /* @__PURE__ */ (() => DexMeasuredExecutionUniswapV4PoolProofSchema.pick({
  blockNumber: true,
  blockHash: true,
  poolId: true,
  poolManagerAddress: true,
  poolManagerCodeHash: true,
  stateViewAddress: true,
  stateViewCodeHash: true,
  sqrtPriceX96: true,
  tick: true,
  protocolFee: true,
  lpFee: true,
  liquidity: true,
}))();
const DexMeasuredExecutionFluidDexPoolProvenanceSchema = /* @__PURE__ */ (() => DexMeasuredExecutionFluidDexPoolProofSchema.pick({
  blockNumber: true,
  blockHash: true,
  dexId: true,
  poolAddress: true,
  factoryAddress: true,
  factoryCodeHash: true,
  liquidityLayerAddress: true,
  liquidityLayerCodeHash: true,
  reservesResolverAddress: true,
  reservesResolverCodeHash: true,
  outputWithdrawableLimitRaw: true,
  outputBorrowableLimitRaw: true,
  outputLiquidityLayerCapRaw: true,
  poolTokenAddresses: true,
}).extend({
  /** Every zero quote the Liquidity Layer cap does not explain. A missing proof fails validation. */
  uncappedZeroQuotes: z.array(z.object({
    amountInRaw: z.string().regex(/^[1-9][0-9]*$/),
    directZeroProof: DexMeasuredExecutionDirectZeroProofSchema.optional(),
  })).max(16),
}))();

/** Public, proof-free projection retained on DEX pool rows. */
export const DexMeasuredExecutionPublicProfileSchema = /* @__PURE__ */ (() => DexMeasuredExecutionProfileSchema.omit({
  quoteProof: true,
  poolBindingProof: true,
  registryBindingProof: true,
  stableSwapNgFactoryBindingProof: true,
  curveCompositeProof: true,
  uniswapV4PoolProof: true,
  fluidDexPoolProof: true,
}).extend({
  observationHistory: DexMeasuredExecutionObservationHistorySchema.transform(toDexMeasuredExecutionPublicHistory).optional(),
  poolProvenance: DexMeasuredExecutionPoolProvenanceSchema.optional(),
  registryProvenance: DexMeasuredExecutionRegistryProvenanceSchema.optional(),
  stableSwapNgFactoryProvenance: DexMeasuredExecutionStableSwapNgFactoryProvenanceSchema.optional(),
  curveCompositeProvenance: z.object({
    blockNumber: z.number().int().nonnegative(),
    blockHash: CanonicalBytes32Schema,
    blockCommitment: z.literal("finalized"),
    poolIndex: z.number().int().nonnegative(),
    factoryAddress: CanonicalEvmAddressSchema,
    factoryCodeHash: CanonicalBytes32Schema,
    registeredPoolAddress: CanonicalEvmAddressSchema,
    implementationAddress: CanonicalEvmAddressSchema,
    implementationCodeHash: CanonicalBytes32Schema,
    quoteFunction: z.enum(["get_dy", "get_dy_underlying"]),
    poolTokenAddresses: z.array(CanonicalEvmAddressSchema).length(2),
    executionTokenAddresses: z.array(CanonicalEvmAddressSchema).min(2).max(8),
    rateProviderAddress: CanonicalEvmAddressSchema.optional(),
    rateProviderCodeHash: CanonicalBytes32Schema.optional(),
    rateProviderUnderlyingAddress: CanonicalEvmAddressSchema.optional(),
    basePoolAddress: CanonicalEvmAddressSchema.optional(),
    basePoolCodeHash: CanonicalBytes32Schema.optional(),
    basePoolTokenAddresses: z.array(CanonicalEvmAddressSchema).min(2).max(8).optional(),
  }).optional(),
  uniswapV4PoolProvenance: DexMeasuredExecutionUniswapV4PoolProvenanceSchema.optional(),
  fluidDexPoolProvenance: DexMeasuredExecutionFluidDexPoolProvenanceSchema.optional(),
}))();
export type DexMeasuredExecutionPublicProfile = z.infer<typeof DexMeasuredExecutionPublicProfileSchema>;

export function toDexMeasuredExecutionPublicProfile(
  input: DexMeasuredExecutionProfile,
  options: { observationHistory?: DexMeasuredExecutionObservationHistory } = {},
): DexMeasuredExecutionPublicProfile {
  const parsed = DexMeasuredExecutionProfileSchema.parse(input);
  const {
    quoteProof,
    poolBindingProof,
    registryBindingProof,
    stableSwapNgFactoryBindingProof,
    curveCompositeProof,
    uniswapV4PoolProof,
    fluidDexPoolProof,
    ...profile
  } = parsed;
  return DexMeasuredExecutionPublicProfileSchema.parse({
    ...profile,
    ...(options.observationHistory ? { observationHistory: options.observationHistory } : {}),
    ...(poolBindingProof
      ? {
          poolProvenance: poolBindingProof,
        }
      : {}),
    ...(registryBindingProof
      ? {
          registryProvenance: registryBindingProof,
        }
      : {}),
    ...(stableSwapNgFactoryBindingProof
      ? {
          stableSwapNgFactoryProvenance: stableSwapNgFactoryBindingProof,
        }
      : {}),
    ...(curveCompositeProof
      ? {
          curveCompositeProvenance: {
            blockNumber: curveCompositeProof.blockNumber,
            blockHash: curveCompositeProof.blockHash,
            blockCommitment: curveCompositeProof.blockCommitment,
            poolIndex: curveCompositeProof.poolIndex,
            factoryAddress: curveCompositeProof.factoryAddress,
            factoryCodeHash: curveCompositeProof.factoryCodeHash,
            registeredPoolAddress: curveCompositeProof.registeredPoolAddress,
            implementationAddress: curveCompositeProof.implementationAddress,
            implementationCodeHash: curveCompositeProof.implementationCodeHash,
            quoteFunction: curveCompositeProof.quoteFunction,
            poolTokenAddresses: curveCompositeProof.poolTokenAddresses,
            executionTokenAddresses: curveCompositeProof.executionTokenAddresses,
            ...(curveCompositeProof.rateProvider
              ? {
                  rateProviderAddress: curveCompositeProof.rateProvider.providerAddress,
                  rateProviderCodeHash: curveCompositeProof.rateProvider.providerCodeHash,
                  rateProviderUnderlyingAddress: curveCompositeProof.rateProvider.underlyingAddress,
                }
              : {}),
            ...(curveCompositeProof.metapool
              ? {
                  basePoolAddress: curveCompositeProof.metapool.basePoolAddress,
                  basePoolCodeHash: curveCompositeProof.metapool.basePoolCodeHash,
                  basePoolTokenAddresses: curveCompositeProof.metapool.basePoolTokenAddresses,
                }
              : {}),
          },
        }
      : {}),
    ...(uniswapV4PoolProof
      ? {
          uniswapV4PoolProvenance: uniswapV4PoolProof,
        }
      : {}),
    ...(fluidDexPoolProof
      ? {
          fluidDexPoolProvenance: {
            ...fluidDexPoolProof,
            uncappedZeroQuotes: quoteProof
              .filter((point) => point.amountOutRaw === "0" && !(
                !point.reverted && point.returnData.length === 66 &&
                BigInt(point.returnData) > BigInt(fluidDexPoolProof.outputLiquidityLayerCapRaw)
              ))
              .map(({ amountInRaw, directZeroProof }) => ({ amountInRaw, directZeroProof })),
          },
        }
      : {}),
  });
}

export const DexMeasuredExecutionValidationReasonSchema = z.enum([
  "invalid-profile",
  "target-generation-mismatch",
  "quote-generation-mismatch",
  "target-snapshot-mismatch",
  "identity-mismatch",
  "tracked-input-mismatch",
  "stale-observation",
  "future-observation",
  "retained-price-mismatch",
  "retained-tvl-mismatch",
  "token-reference-price-mismatch",
  "quote-price-mismatch",
  "capacity-above-retained-tvl-bound",
  "invalid-capacity-curve",
  "invalid-quote-proof",
]);
export type DexMeasuredExecutionValidationReason = z.infer<typeof DexMeasuredExecutionValidationReasonSchema>;

function canonicalPart(value: string): string {
  return value.trim().toLowerCase();
}

export function buildDexMeasuredExecutionTargetId(input: {
  adapterProfileId: string;
  stablecoinId: string;
  chain: string;
  protocol: string;
  poolId: string;
  tokenInAddress: string;
  tokenOutAddress: string;
  poolTokenAddresses?: readonly string[];
  feePips?: number;
  tickSpacing?: number;
  hookAddress?: string;
}): string {
  return [
    DEX_MEASURED_TARGET_SCHEMA_VERSION,
    canonicalPart(input.adapterProfileId),
    canonicalPart(input.stablecoinId),
    canonicalPart(input.chain),
    canonicalPart(input.protocol),
    canonicalExitRouteScopedId(input.chain, input.poolId),
    canonicalExitRouteScopedId(input.chain, input.tokenInAddress),
    canonicalExitRouteScopedId(input.chain, input.tokenOutAddress),
    ...(input.poolTokenAddresses ?? []).map((address) => canonicalExitRouteScopedId(input.chain, address)),
    input.feePips ?? "na",
    ...(input.tickSpacing != null ? [input.tickSpacing] : []),
    ...(input.hookAddress != null ? [canonicalExitRouteScopedId(input.chain, input.hookAddress)] : []),
  ]
    .map((part) => String(part).trim())
    .join("|");
}

export function getDexMeasuredExecutionProbeNotionals(retainedTvlUsd: number): number[] {
  if (!Number.isFinite(retainedTvlUsd) || retainedTvlUsd <= 0) return [];
  if (retainedTvlUsd >= 2_500_000) {
    return [DEX_MEASURED_MARGINAL_NOTIONAL_USD, ...DEX_MEASURED_CAPACITY_NOTIONALS_USD];
  }
  if (retainedTvlUsd >= 250_000) {
    return [DEX_MEASURED_MARGINAL_NOTIONAL_USD, 100_000, 1_000_000];
  }
  return [DEX_MEASURED_MARGINAL_NOTIONAL_USD, 100_000];
}

function roundUsd(value: number): number {
  return Math.round(Math.max(0, value) * 100) / 100;
}

function roundRatio(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 1_000_000) / 1_000_000;
}

function relativeDifference(left: number, right: number): number {
  if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0 || right <= 0) return Infinity;
  return Math.abs(left / right - 1);
}

function matchesMeasuredMarketMark(
  quoted: DexMeasuredExecutionProfile["tokenIn"],
  target: DexMeasuredExecutionTarget["tokenIn"],
  capturedAt: number,
): boolean {
  const left = quoted.marketMark;
  const right = target.marketMark;
  // A legacy writer omitted the mark. The numerical snapshot still has to match,
  // and closure admission separately requires each quote's own evidence.
  if (!left) return true;
  return right != null && left.stablecoinId === right.stablecoinId && left.stablecoinId === target.trackedAssetId &&
    left.priceUsd === right.priceUsd && left.priceUsd === quoted.referencePriceUsd &&
    right.priceUsd === target.referencePriceUsd &&
    left.source === right.source && left.observedAtSec === right.observedAtSec && left.observedAtSec <= capturedAt;
}

export function rawAmountToUsdOrNull(rawAmount: bigint | string, decimals: number, referencePriceUsd: number): number | null {
  try {
    const amount = BigInt(rawAmount);
    if (amount < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
    const priceScale = 100_000_000n;
    const usdScale = 1_000_000n;
    const priceScaled = BigInt(Math.round(referencePriceUsd * Number(priceScale)));
    if (priceScaled <= 0n) return null;
    const usdScaled = amount * priceScaled * usdScale / (10n ** BigInt(decimals) * priceScale);
    const usd = Number(usdScaled) / Number(usdScale);
    return Number.isFinite(usd) && usd >= 0 ? usd : null;
  } catch {
    return null;
  }
}

/**
 * Quote cost and cost-bound verdict. The verdict is decided on the micro-USD
 * legs in integers, so an output of exactly 98% passes the 200 bps bound even
 * when the floating cost reads 200.00000000000003.
 */
export function dexMeasuredQuoteCost(inputUsd: number, outputUsd: number): { costBps: number; passesCostBound: boolean } | null {
  if (!Number.isFinite(inputUsd) || !Number.isFinite(outputUsd) || inputUsd <= 0 || outputUsd < 0) return null;
  const inputMicroUsd = Math.round(inputUsd * 1_000_000);
  const outputMicroUsd = Math.round(outputUsd * 1_000_000);
  // Extreme finite legs overflow the micro-USD scale; that is not a quote.
  if (!Number.isFinite(inputMicroUsd) || !Number.isFinite(outputMicroUsd)) return null;
  const input = BigInt(inputMicroUsd);
  const output = BigInt(outputMicroUsd);
  if (input <= 0n) return null;
  return {
    costBps: Math.max(0, (1 - outputUsd / inputUsd) * 10_000),
    passesCostBound: output * 10_000n >= input * BigInt(10_000 - DEX_MEASURED_MAX_COST_BPS),
  };
}

/** Build fixed P4 points from quoted passing inputs only; never interpolates. */
export function buildDexMeasuredCapacityCurve(
  proof: readonly Pick<DexMeasuredExecutionQuotePointProof, "inputUsd" | "costBps" | "passesCostBound">[],
  retainedTvlUsd: number,
): z.infer<typeof ExitRouteCapacityPointSchema>[] {
  const tvlBound = retainedTvlUsd * 1.5;
  const passingQuotes = proof
    .filter((point) => point.passesCostBound && point.inputUsd <= tvlBound)
    .filter(
      (point) =>
        Number.isFinite(point.inputUsd) &&
        point.inputUsd > 0 &&
        Number.isFinite(point.costBps) &&
        point.costBps >= 0 &&
        // A recorded legacy pass inside the tolerance band stays a pass here,
        // exactly as the quote-proof check accepted it.
        acceptedExitRouteCostVerdict(point.passesCostBound, point.costBps, DEX_MEASURED_MAX_COST_BPS),
    )
    .sort((left, right) => left.inputUsd - right.inputUsd || right.costBps - left.costBps);

  return DEX_MEASURED_CAPACITY_NOTIONALS_USD.map((requestedNotionalUsd) => {
    const definingQuote = passingQuotes.reduce<(typeof passingQuotes)[number] | null>(
      (largest, quote) =>
        quote.inputUsd <= requestedNotionalUsd &&
        (largest === null ||
          quote.inputUsd > largest.inputUsd ||
          (quote.inputUsd === largest.inputUsd && quote.costBps > largest.costBps))
          ? quote
          : largest,
      null,
    );
    const executableUsd = roundUsd(definingQuote?.inputUsd ?? 0);
    return {
      requestedNotionalUsd,
      maxCostBps: DEX_MEASURED_MAX_COST_BPS,
      executableUsd,
      completionRatio: roundRatio(executableUsd / requestedNotionalUsd),
      ...(definingQuote ? { executionCostBps: acceptedExitRouteCostBpsAtBound(definingQuote.costBps, DEX_MEASURED_MAX_COST_BPS) } : {}),
    };
  });
}

/**
 * New profiles attest realized capacity-point cost. Legacy profiles remain
 * valid when that additive field is absent; V9 then uses the request bound.
 */
function dexMeasuredCapacityPointMatchesProof(
  claimed: z.infer<typeof ExitRouteCapacityPointSchema> | undefined,
  rebuilt: z.infer<typeof ExitRouteCapacityPointSchema>,
): boolean {
  return (
    claimed != null &&
    claimed.requestedNotionalUsd === rebuilt.requestedNotionalUsd &&
    claimed.maxCostBps === rebuilt.maxCostBps &&
    Math.abs(claimed.executableUsd - rebuilt.executableUsd) <= 0.01 &&
    Math.abs(claimed.completionRatio - rebuilt.completionRatio) <= 0.000001 &&
    (claimed.executionCostBps == null ||
      (rebuilt.executionCostBps != null &&
        Math.abs(claimed.executionCostBps - rebuilt.executionCostBps) <= 0.02))
  );
}

/**
 * Independent consumer-side validation. Producer rows that fail any check stay
 * in the capability denominator but cannot emit measured observations.
 */
export function validateDexMeasuredExecutionProfile(input: {
  profile: unknown;
  quotedTarget: DexMeasuredExecutionTarget;
  currentTarget: DexMeasuredExecutionTarget;
  expectedTargetGenerationId: string;
  expectedQuoteGenerationId: string;
  nowSec: number;
}): DexMeasuredExecutionValidationReason[] {
  const parsed = DexMeasuredExecutionProfileSchema.safeParse(input.profile);
  if (!parsed.success) return ["invalid-profile"];
  const profile = parsed.data;
  const issues = new Set<DexMeasuredExecutionValidationReason>();
  const quotedTarget = input.quotedTarget;
  const currentTarget = input.currentTarget;

  if (
    canonicalPart(profile.chain) !== canonicalPart(currentTarget.chain) ||
    canonicalPart(profile.protocol) !== canonicalPart(currentTarget.protocol) ||
    canonicalPart(profile.poolId) !== canonicalPart(currentTarget.poolId) ||
    profile.targetId !== currentTarget.targetId ||
    currentTarget.targetId !== quotedTarget.targetId ||
    profile.adapterProfileId !== currentTarget.adapterProfileId
  ) issues.add("identity-mismatch");
  for (const proof of [profile.uniswapV4PoolProof, profile.fluidDexPoolProof, profile.stableSwapNgFactoryBindingProof, profile.curveCompositeProof]) {
    if (proof && (proof.blockNumber !== profile.blockNumber || proof.blockHash !== profile.blockHash)) {
      issues.add("identity-mismatch");
    }
  }
  if (profile.targetGenerationId !== input.expectedTargetGenerationId) issues.add("target-generation-mismatch");
  if (profile.quoteGenerationId !== input.expectedQuoteGenerationId) issues.add("quote-generation-mismatch");
  if (profile.tokenIn.trackedAssetId !== currentTarget.stablecoinId) issues.add("tracked-input-mismatch");
  if (profile.quotedAt > input.nowSec + 60) issues.add("future-observation");
  // quotedAt is the pinned source-block clock, not target collection time.
  // Finalized state can predate capture; generation and exact-snapshot checks
  // bind it to this target, while the adapter budget below governs freshness.
  if (
    input.nowSec - profile.quotedAt >
    getDexMeasuredExecutionFreshnessMaxSec()
  ) issues.add("stale-observation");

  const retainedPrice = currentTarget.retainedPoolPriceUsd;
  if (
    !Number.isFinite(retainedPrice) ||
    retainedPrice <= 0 ||
    Math.abs(profile.retainedPoolPriceUsdAtQuote / retainedPrice - 1) > 0.02
  ) issues.add("retained-price-mismatch");
  if (relativeDifference(profile.retainedTvlUsdAtQuote, currentTarget.retainedTvlUsd) > 0.2) {
    issues.add("retained-tvl-mismatch");
  }
  if (
    relativeDifference(profile.tokenIn.referencePriceUsd, currentTarget.tokenIn.referencePriceUsd) > 0.02 ||
    relativeDifference(profile.tokenOut.referencePriceUsd, currentTarget.tokenOut.referencePriceUsd) > 0.02
  ) issues.add("token-reference-price-mismatch");
  const exactSnapshotMatches =
    profile.targetId === quotedTarget.targetId &&
    profile.adapterProfileId === quotedTarget.adapterProfileId &&
    canonicalPart(profile.chain) === canonicalPart(quotedTarget.chain) &&
    canonicalPart(profile.protocol) === canonicalPart(quotedTarget.protocol) &&
    canonicalPart(profile.poolId) === canonicalPart(quotedTarget.poolId) &&
    JSON.stringify(profile.poolTokenAddresses ?? null) === JSON.stringify(quotedTarget.poolTokenAddresses ?? null) &&
    canonicalPart(profile.tokenIn.address) === canonicalPart(quotedTarget.tokenIn.address) &&
    canonicalPart(profile.tokenOut.address) === canonicalPart(quotedTarget.tokenOut.address) &&
    profile.tokenIn.symbol === quotedTarget.tokenIn.symbol &&
    profile.tokenOut.symbol === quotedTarget.tokenOut.symbol &&
    profile.tokenIn.decimals === quotedTarget.tokenIn.decimals &&
    profile.tokenOut.decimals === quotedTarget.tokenOut.decimals &&
    profile.tokenIn.trackedAssetId === quotedTarget.tokenIn.trackedAssetId &&
    profile.tokenOut.trackedAssetId === quotedTarget.tokenOut.trackedAssetId &&
    matchesMeasuredMarketMark(profile.tokenIn, quotedTarget.tokenIn, quotedTarget.capturedAt) &&
    matchesMeasuredMarketMark(profile.tokenOut, quotedTarget.tokenOut, quotedTarget.capturedAt) &&
    profile.feePips === quotedTarget.feePips &&
    profile.tickSpacing === quotedTarget.tickSpacing &&
    profile.hookAddress === quotedTarget.hookAddress &&
    Math.abs(profile.retainedTvlUsdAtQuote - quotedTarget.retainedTvlUsd) <= 0.01 &&
    Math.abs(profile.retainedPoolPriceUsdAtQuote - quotedTarget.retainedPoolPriceUsd) <= 0.00000001 &&
    Math.abs(profile.tokenIn.referencePriceUsd - quotedTarget.tokenIn.referencePriceUsd) <= 0.00000001 &&
    Math.abs(profile.tokenOut.referencePriceUsd - quotedTarget.tokenOut.referencePriceUsd) <= 0.00000001;
  if (!exactSnapshotMatches) issues.add("target-snapshot-mismatch");

  // Token symbols are display labels resolved from the pool source and can be
  // absent upstream (the target builder then substitutes the tracked asset id).
  // They are not identity: address, decimals, tracked asset id, fee, tick
  // spacing, hook and pool order below pin the same pool exactly.
  const currentIdentityMatches =
    canonicalPart(profile.tokenIn.address) === canonicalPart(currentTarget.tokenIn.address) &&
    canonicalPart(profile.tokenOut.address) === canonicalPart(currentTarget.tokenOut.address) &&
    profile.tokenIn.decimals === currentTarget.tokenIn.decimals &&
    profile.tokenOut.decimals === currentTarget.tokenOut.decimals &&
    profile.tokenIn.trackedAssetId === currentTarget.tokenIn.trackedAssetId &&
    profile.tokenOut.trackedAssetId === currentTarget.tokenOut.trackedAssetId &&
    profile.feePips === currentTarget.feePips &&
    profile.tickSpacing === currentTarget.tickSpacing &&
    profile.hookAddress === currentTarget.hookAddress;
  const currentPoolOrderMatches =
    JSON.stringify(profile.poolTokenAddresses ?? null) === JSON.stringify(currentTarget.poolTokenAddresses ?? null);
  if (!currentIdentityMatches || !currentPoolOrderMatches) issues.add("identity-mismatch");

  const recomputedProof = profile.quoteProof.map((point) => {
    const inputUsd = rawAmountToUsdOrNull(point.amountInRaw, profile.tokenIn.decimals, profile.tokenIn.referencePriceUsd);
    const outputUsd = rawAmountToUsdOrNull(point.amountOutRaw, profile.tokenOut.decimals, profile.tokenOut.referencePriceUsd);
    if (inputUsd == null || outputUsd == null || inputUsd <= 0) return null;
    const cost = dexMeasuredQuoteCost(inputUsd, outputUsd);
    if (cost == null) return null;
    return {
      inputUsd,
      outputUsd,
      costBps: cost.costBps,
      passesCostBound: acceptedExitRouteCostVerdict(point.passesCostBound, cost.costBps, profile.maxCostBps),
    };
  });
  if (
    recomputedProof.some((point) => point == null) ||
    recomputedProof.some((point, index) => {
      if (point == null) return true;
      const claimed = profile.quoteProof[index]!;
      return Math.abs(point.inputUsd - claimed.inputUsd) > 0.02 ||
        Math.abs(point.outputUsd - claimed.outputUsd) > 0.02 ||
        Math.abs(point.costBps - claimed.costBps) > 0.02 ||
        point.passesCostBound !== claimed.passesCostBound ||
        (claimed.reverted === true
          ? claimed.amountOutRaw !== "0" ||
            claimed.outputUsd !== 0 ||
            Math.abs(claimed.costBps - 10_000) > 0.02 ||
            claimed.passesCostBound
          : claimed.returnData === "0x");
    })
  ) issues.add("invalid-quote-proof");
  const recomputedMarginal = recomputedProof[0];
  if (
    recomputedMarginal == null ||
    Math.abs(profile.marginalOutputRatio - recomputedMarginal.outputUsd / recomputedMarginal.inputUsd) > 0.000001
  ) issues.add("invalid-quote-proof");
  // A marginal quote below the cost bound is valid measured zero-capacity
  // evidence. Only an implausibly favorable quote breaches the spot guard.
  if (
    recomputedMarginal == null ||
    recomputedMarginal.outputUsd / recomputedMarginal.inputUsd > DEX_MEASURED_MAX_FAVORABLE_OUTPUT_RATIO
  ) {
    issues.add("quote-price-mismatch");
  }

  const rebuiltCurve = buildDexMeasuredCapacityCurve(
    recomputedProof.filter((point): point is NonNullable<typeof point> => point != null),
    profile.retainedTvlUsdAtQuote,
  );
  const curveMatches = rebuiltCurve.every((rebuilt, index) =>
    dexMeasuredCapacityPointMatchesProof(profile.capacityCurve[index], rebuilt),
  );
  if (!curveMatches) issues.add("invalid-capacity-curve");

  const sortedProof = [...profile.quoteProof].sort((left, right) => left.inputUsd - right.inputUsd);
  const probeNotionals = getDexMeasuredExecutionProbeNotionals(profile.retainedTvlUsdAtQuote);
  let firstFailedProbeIndex = -1;
  for (let index = 0; index < probeNotionals.length; index += 1) {
    const notional = probeNotionals[index]!;
    const exactPoint = sortedProof.find((point) => Math.abs(point.inputUsd - notional) <= 0.02);
    if (firstFailedProbeIndex === -1) {
      if (!exactPoint) {
        issues.add("invalid-quote-proof");
        break;
      }
      if (!exactPoint.passesCostBound) firstFailedProbeIndex = index;
    } else if (exactPoint) {
      issues.add("invalid-quote-proof");
      break;
    }
  }
  if (
    Math.abs((sortedProof[0]?.inputUsd ?? 0) - DEX_MEASURED_MARGINAL_NOTIONAL_USD) > 0.02 ||
    sortedProof.some((point, index) => index > 0 && point.inputUsd <= sortedProof[index - 1]!.inputUsd) ||
    sortedProof.some((point) =>
      point.passesCostBound !== acceptedExitRouteCostVerdict(point.passesCostBound, point.costBps, profile.maxCostBps))
  ) issues.add("invalid-quote-proof");

  const probeCeiling = probeNotionals[probeNotionals.length - 1] ?? 0;
  const retainedTvlBound = profile.retainedTvlUsdAtQuote * 1.5;
  for (const capacityPoint of profile.capacityCurve) {
    if (capacityPoint.executableUsd > 0 && !sortedProof.some(
      (point) => point.passesCostBound && Math.abs(point.inputUsd - capacityPoint.executableUsd) <= 0.02,
    )) issues.add("invalid-quote-proof");
    if (capacityPoint.requestedNotionalUsd <= probeCeiling && capacityPoint.executableUsd < capacityPoint.requestedNotionalUsd) {
      const hasFailingUpperBracket = sortedProof.some((point) =>
        !point.passesCostBound &&
        point.inputUsd > capacityPoint.executableUsd &&
        point.inputUsd <= capacityPoint.requestedNotionalUsd + 0.02
      );
      const hasPassingProbeAbovePolicyCap = sortedProof.some((point) =>
        point.passesCostBound &&
        point.inputUsd > retainedTvlBound + 0.01 &&
        point.inputUsd <= capacityPoint.requestedNotionalUsd + 0.02
      );
      if (!hasFailingUpperBracket && !hasPassingProbeAbovePolicyCap) issues.add("invalid-quote-proof");
    }
  }

  if (profile.capacityCurve.some((point) => point.executableUsd > currentTarget.retainedTvlUsd * 1.5 + 0.01)) {
    issues.add("capacity-above-retained-tvl-bound");
  }

  const expectedTargetId = buildDexMeasuredExecutionTargetId({
    adapterProfileId: profile.adapterProfileId,
    stablecoinId: currentTarget.stablecoinId,
    chain: currentTarget.chain,
    protocol: currentTarget.protocol,
    poolId: currentTarget.poolId,
    tokenInAddress: profile.tokenIn.address,
    tokenOutAddress: profile.tokenOut.address,
    ...(profile.poolTokenAddresses ? { poolTokenAddresses: profile.poolTokenAddresses } : {}),
    ...(profile.feePips != null ? { feePips: profile.feePips } : {}),
    ...(profile.tickSpacing != null ? { tickSpacing: profile.tickSpacing } : {}),
    ...(profile.hookAddress != null ? { hookAddress: profile.hookAddress } : {}),
  });
  if (profile.targetId !== expectedTargetId) {
    issues.add("identity-mismatch");
  }

  return [...issues];
}
