import { z } from "zod";
import { NativeReserveQuantityBasisSchema } from "../../types/live-reserve-core";
import { ReserveNavSupplyAdmissionReviewSchema } from "../../types/reserve-nav-supply";
import { StrictIsoDateSchema } from "../../types/safety-schema-primitives";
import {
  AbsoluteUrlSchema,
  EvmAddressSchema,
  IcpCanisterIdSchema,
  LiveReserveRiskSchema,
  OptionalEvmRpcFields,
  OptionalOracleFreshnessFields,
  RequiredSourceUrlsFields,
  TrackedExposureFields,
  optionalParams,
  requiredParams,
  reserveSliceDescriptorSchema,
} from "./shared";

/**
 * Largest reserve-vs-supply observation skew any reviewed scope may accept.
 * Equal to chainlink-por's default oracle age cap: no reviewed perimeter
 * compares totals observed more than two days apart.
 */
const MAX_RESERVE_SUPPLY_SKEW_CAP_SEC = 2 * 24 * 60 * 60;

const LIABILITY_SUPPLY_READER_VALUES = [
  "evm-erc20",
  "tron-trc20",
  "solana-spl-mint",
  "aptos-fungible-asset",
] as const;

const LIABILITY_SCOPE_EXCLUSION_RELATION_VALUES = [
  "lock-mint-representation",
  "third-party-bridge-representation",
] as const;

/**
 * Default reserve/supply time-skew bound for a reviewed issuer-native scope
 * that sets no `maxReserveSupplySkewSec`. Four hours keeps denominator drift
 * near 0.2% at USD1's largest observed intraday supply move (0.49% in 15 h on
 * 2026-07-15; docs/live-reserves.md "Reviewed liability scopes").
 */
export const DEFAULT_MAX_RESERVE_SUPPLY_SKEW_SEC = 4 * 60 * 60;

const issuerNativeLiabilityScopeSchema = z
  .object({
    basis: z.literal("issuer-native-supply"),
    reviewedAt: StrictIsoDateSchema,
    evidenceRef: z.string().trim().min(1),
    included: z.array(z.object({
      chain: z.string().trim().min(1),
      /** Exact deployment, required on every entry of a chain that hosts more than one. */
      address: z.string().trim().min(1).optional(),
      reader: z.enum(LIABILITY_SUPPLY_READER_VALUES),
    }).strict()).min(1),
    excluded: z.array(z.object({
      chain: z.string().trim().min(1),
      address: z.string().trim().min(1).optional(),
      relation: z.enum(LIABILITY_SCOPE_EXCLUSION_RELATION_VALUES),
      backedBy: z.string().trim().min(1).optional(),
      reason: z.string().trim().min(1),
    }).strict()),
    maxReserveSupplySkewSec: z.number().int().positive().max(MAX_RESERVE_SUPPLY_SKEW_CAP_SEC).optional(),
  })
  .strict()
  .superRefine((scope, ctx) => {
    const seen = new Map<string, Set<string | undefined>>();
    for (const [index, { chain, address }] of [...scope.included, ...scope.excluded].entries()) {
      const addresses = seen.get(chain);
      // One included deployment per chain; a repeat must name distinct addresses throughout.
      if (addresses && (index < scope.included.length || !address || addresses.has(undefined) || addresses.has(address))) {
        ctx.addIssue({ code: "custom", message: `chain ${chain} is classified more than once` });
      }
      seen.set(chain, (addresses ?? new Set()).add(address));
    }
  });

/** The readable deployments are not comparable with the feed's reserve
 *  perimeter (Kinesis KAU: the feed covers the whole native-chain program
 *  while `totalSupply()` reads only the Ethereum representation). Supply stays
 *  diagnostic and no ratio is published. */
const notComparableLiabilityScopeSchema = z
  .object({
    basis: z.literal("not-comparable"),
    canonicalChain: z.string().trim().min(1),
    reason: z.string().trim().min(1),
  })
  .strict();

/**
 * Reviewed liability perimeter shared by supply-comparing reserve adapters
 * (chainlink-por, usd1-bundle-oracle). Every catalog chain of an
 * `issuer-native-supply` scope must be either included (read with the named
 * reader) or excluded with its relation and reason; an unclassified chain
 * withholds the ratio at runtime.
 */
const liabilityScopeSchema = z.discriminatedUnion("basis", [
  issuerNativeLiabilityScopeSchema,
  notComparableLiabilityScopeSchema,
]);
export type LiabilityScope = z.output<typeof liabilityScopeSchema>;
export type IssuerNativeLiabilityScope = z.output<typeof issuerNativeLiabilityScopeSchema>;
export type NotComparableLiabilityScope = z.output<typeof notComparableLiabilityScopeSchema>;

const chainlinkNavParamsSchema = z
  .object({
    navScope: z.enum(["native-fund-share", "portfolio"]),
    oracleAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    assetLabel: z.string(),
    assetRisk: LiveReserveRiskSchema,
    sourceKey: z.string()
      .trim()
      .min(3)
      .max(160)
      .regex(/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._:/-]*$/)
      .optional(),
    oracleMethod: z.literal("latestRoundData").optional(),
    /** Issuer-declared reserve wallets holding a USD stablecoin (or its 1:1 receipt). The NAV slice becomes the remainder. */
    declaredHoldings: z.array(z.object({
      sourceKey: z.string().regex(/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._:/-]*$/),
      label: z.string().min(1),
      risk: LiveReserveRiskSchema,
      coinId: z.string().min(1),
      depType: z.literal("collateral"),
      tokenAddress: EvmAddressSchema,
      decimals: z.number().int().min(0).max(18),
      wallets: z.array(EvmAddressSchema).min(1).max(8),
    }).strict()).min(1).max(4).optional(),
    ...OptionalEvmRpcFields,
    ...OptionalOracleFreshnessFields,
  })
  .strict();

const jpmorganNavParamsSchema = z.object({
  supplyAdmissionReview: ReserveNavSupplyAdmissionReviewSchema.optional(),
}).strict();

const chronicleNavParamsSchema = z
  .object({
    navScope: z.enum(["native-fund-share", "portfolio"]),
    consumerAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    assetLabel: z.string(),
    assetRisk: LiveReserveRiskSchema,
    ...OptionalEvmRpcFields,
    ...OptionalOracleFreshnessFields,
  })
  .strict();

const superstateLiquidityParamsSchema = chainlinkNavParamsSchema
  .extend({
    liquidityUrl: AbsoluteUrlSchema,
    ticker: z.enum(["USTB", "USCC"]),
  })
  .strict();

/** USD1's liabilities are always measured against a reviewed issuer-native
 *  perimeter; the oracle numerator is BitGo-reported USD1 redemption assets. */
const usd1BundleOracleParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    liabilityScope: issuerNativeLiabilityScopeSchema,
  })
  .strict();

const chainlinkPorParamsSchema = z
  .object({
    porFeedAddress: EvmAddressSchema,
    assetLabel: z.string(),
    assetRisk: LiveReserveRiskSchema,
    reserveUnit: z.enum(["USD", "XAU", "XAG", "XAU_G", "XAG_G", "SHARES"]).optional(),
    ...OptionalEvmRpcFields,
    ...OptionalOracleFreshnessFields,
    /** Reviewed liability perimeter: an issuer-native chain classification, or
     *  a declared not-comparable basis (Kinesis KAU) that withholds the ratio. */
    liabilityScope: liabilityScopeSchema.optional(),
  })
  .strict();

const unitedPorParamsSchema = z
  .object({
    slice: reserveSliceDescriptorSchema,
  })
  .strict();

// Kerne's hourly EIP-191-signed proof of reserves: the adapter verifies the
// signature against the pinned `signerAddress` and cross-checks the combined
// USDC balance at the configured PSM contracts on Base.
const kerneSignedPorParamsSchema = z
  .object({
    signerAddress: EvmAddressSchema,
    psmAddresses: z.array(EvmAddressSchema).min(1),
  })
  .strict();

const singleAssetProbeSchema = z
  .object({
    kind: z.literal("json-path"),
    path: z.array(z.string()).min(1),
    scale: z.number().positive().optional(),
  })
  .strict();

const singleAssetParamsSchema = z
  .object({
    label: z.string(),
    ...TrackedExposureFields,
    ...OptionalEvmRpcFields,
    reserveProbe: singleAssetProbeSchema.optional(),
    supplyProbe: singleAssetProbeSchema.optional(),
    timestampProbe: singleAssetProbeSchema.optional(),
    reserveSourceLabel: z.string().optional(),
    nativeQuantityBasis: NativeReserveQuantityBasisSchema.optional(),
    reserveUnit: z.literal("CAD").optional(),
    liabilityTimestampComponents: z.object({
      path: z.array(z.string()).min(1),
      identityField: z.string().min(1),
      timestampField: z.string().min(1),
      quantityField: z.string().min(1),
    }).strict().optional(),
  })
  .strict();

// DGLD's Gold Token SA bar registry emits a single allocated-PAMP-gold slice
// (untracked-exogenous-asset, no coinId), so params carry only the reviewed
// slice identity; the reserve-oz / supply ratio is measured from the registry.
const dgldGoldMapperParamsSchema = z
  .object({
    label: z.string(),
    risk: LiveReserveRiskSchema,
  })
  .strict();

// Matrixdock XAGm FallbackReserveFeed: an issuer-transmitted on-chain silver
// reserve. The slice is physical silver (no tracked coinId), so params pin the
// two Ethereum contracts plus the Sui coin type whose supply completes the
// cross-chain liability denominator.
const matrixdockFrsParamsSchema = z
  .object({
    label: z.string(),
    risk: LiveReserveRiskSchema,
    feedAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    suiCoinType: z.string().min(1),
    ...OptionalEvmRpcFields,
  })
  .strict();

// Gold DAO GLDT: a single allocated-gold slice whose reserve mass is measured
// on-chain as the swap canister's locked GLD NFT balances (gram-denominated
// via each canister's `division`) against the ICRC-1 GLDT ledger supply. The
// swap and ledger canisters are pinned; the NFT canisters are read from
// `get_swap_configs` at runtime.
const icpGldtParamsSchema = z
  .object({
    swapCanisterId: IcpCanisterIdSchema,
    ledgerCanisterId: IcpCanisterIdSchema,
    label: z.string(),
    risk: LiveReserveRiskSchema,
  })
  .strict();

const curatedValidatedParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    // Ondo pays redemptions from token sources behind its router, not from the
    // curated reserve book, so the router's own inventory getter is the bound.
    redemptionCapacity: z
      .object({
        kind: z.literal("ondo-token-router"),
        managerAddress: EvmAddressSchema,
        routerAddress: EvmAddressSchema,
        outputTokenAddress: EvmAddressSchema,
        outputDecimals: z.number().int().nonnegative().max(36),
        outputCoinId: z.string(),
        ...RequiredSourceUrlsFields,
      })
      .strict()
      .optional(),
  })
  .strict();

export const NAV_AND_POR_PARAMS = {
  "chainlink-nav": requiredParams(chainlinkNavParamsSchema),
  "jpmorgan-nav": optionalParams(jpmorganNavParamsSchema),
  "chronicle-nav": requiredParams(chronicleNavParamsSchema),
  "chainlink-por": requiredParams(chainlinkPorParamsSchema),
  "curated-validated": optionalParams(curatedValidatedParamsSchema),
  "kerne-signed-por": requiredParams(kerneSignedPorParamsSchema),
  "single-asset": requiredParams(singleAssetParamsSchema, (config, ctx) => {
    // These fields have no runtime meaning in the onchain liveness reader.
    // Reject them at authoring time instead of silently accepting a false probe.
    const params = config.params;
    if (!params) return;
    const httpFields = ["reserveProbe", "supplyProbe", "timestampProbe", "liabilityTimestampComponents", "reserveUnit"] as const;
    if (config.inputs.primary.kind !== "http-json") {
      for (const field of httpFields) {
        if (params[field] !== undefined) {
          ctx.addIssue({ code: "custom", path: ["params", field], message: "HTTP reserve probes are unsupported by the onchain liveness reader" });
        }
      }
      return;
    }
    if (params.reserveUnit === undefined && params.liabilityTimestampComponents === undefined) return;
    if (config.version !== 2) {
      ctx.addIssue({ code: "custom", path: ["version"], message: "Native reserve units and liability-component clocks require version 2" });
    }
    for (const field of ["reserveUnit", "liabilityTimestampComponents", "reserveProbe", "supplyProbe"] as const) {
      if (params[field] === undefined) {
        ctx.addIssue({ code: "custom", path: ["params", field], message: "Native reserve-unit reporting requires paired reserve and liability probes" });
      }
    }
    if (params.timestampProbe !== undefined) {
      ctx.addIssue({ code: "custom", path: ["params", "timestampProbe"], message: "A liability component clock cannot date the reserve book" });
    }
  }),
  "superstate-liquidity": requiredParams(superstateLiquidityParamsSchema),
  "united-por": requiredParams(unitedPorParamsSchema),
  "usd1-bundle-oracle": requiredParams(usd1BundleOracleParamsSchema),
  "dgld-gold-mapper": requiredParams(dgldGoldMapperParamsSchema),
  "matrixdock-frs": requiredParams(matrixdockFrsParamsSchema),
  "icp-gldt": requiredParams(icpGldtParamsSchema),
} as const;
