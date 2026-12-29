import { z } from "zod";
import { StrictIsoDateSchema } from "../../types/safety-schema-primitives";
import {
  AbsoluteUrlSchema,
  EVM_ADDRESS_PATTERN,
  EvmAddressFields,
  EvmAddressSchema,
  EvmSelectorSchema,
  EvmWordSchema,
  LiveReserveRiskSchema,
  LiveReserveRpcModeSchema,
  NonemptySourceUrlsFields,
  OptionalEvmRpcFields,
  OptionalSourceUrlsFields,
  RequiredSourceUrlsFields,
  TrackedExposureFields,
  optionalParams,
  redemptionRateProbeSchema,
  requiredParams,
  reserveSliceDescriptorSchema,
} from "./shared";

const mocDocParamsSchema = z.object({ rpcUrl: AbsoluteUrlSchema }).strict();

const mocV3BucketSchema = z
  .object({
    ...EvmAddressFields,
    expectedProxyCodeHash: EvmWordSchema,
    expectedImplementationAddress: EvmAddressSchema,
    expectedImplementationCodeHash: EvmWordSchema,
    collateralToken: EvmAddressSchema,
    collateralDecimals: z.number().int().nonnegative().max(36),
    expectedPegContainerProvider: EvmAddressSchema,
    expectedPriceProvider: EvmAddressSchema,
  })
  .strict();

const mocV3BucketsParamsSchema = z
  .object({
    rpcUrl: z.literal("https://public-node.rsk.co"),
    fallbackRpcUrl: z.literal("https://mycrypto.rsk.co"),
    confirmationDepth: z.number().int().positive().max(256),
    maxBlockAgeSec: z.number().int().positive(),
    maxFutureSkewSec: z.number().int().nonnegative(),
    maxMarketProtocolDivergencePct: z.number().positive().max(100),
    walletExcessInfoPct: z.number().nonnegative().max(100),
    walletExcessDegradedPct: z.number().positive().max(100),
    branchMaterialityPct: z.number().positive().max(100),
    canonicalUsdrif: z
      .object({
        ...EvmAddressFields,
        expectedProxyCodeHash: EvmWordSchema,
        decimals: z.number().int().nonnegative().max(36),
      })
      .strict(),
    rifToken: z
      .object({
        ...EvmAddressFields,
        expectedCodeHash: EvmWordSchema,
        decimals: z.number().int().nonnegative().max(36),
      })
      .strict(),
    docToken: z
      .object({
        ...EvmAddressFields,
        expectedCodeHash: EvmWordSchema,
        decimals: z.number().int().nonnegative().max(36),
      })
      .strict(),
    rifBucket: mocV3BucketSchema,
    docBucket: mocV3BucketSchema,
    ...RequiredSourceUrlsFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.walletExcessInfoPct >= params.walletExcessDegradedPct) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["walletExcessInfoPct"],
        message: "walletExcessInfoPct must be less than walletExcessDegradedPct",
      });
    }
    if (params.rifBucket.collateralToken.toLowerCase() !== params.rifToken.address.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rifBucket", "collateralToken"],
        message: "RIF bucket collateral token must match rifToken.address",
      });
    }
    if (params.docBucket.collateralToken.toLowerCase() !== params.docToken.address.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["docBucket", "collateralToken"],
        message: "DOC bucket collateral token must match docToken.address",
      });
    }
  });

const fxParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
  })
  .strict();

const collateralPositionsRedemptionBridgeSchema = z
  .object({
    chain: z.string(),
    rpcMode: LiveReserveRpcModeSchema,
    holder: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    tokenDecimals: z.number().int().nonnegative(),
    priceAddress: EvmAddressSchema.optional(),
    ...OptionalEvmRpcFields,
  })
  .strict();

const collateralPositionsRedemptionBasketBridgeSchema = z
  .object({
    label: z.string().trim().min(1),
    bridgeAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    tokenDecimals: z.number().int().nonnegative(),
  })
  .strict();

const collateralPositionsRedemptionBridgeBasketSchema = z
  .object({
    chain: z.string().min(1),
    rpcMode: LiveReserveRpcModeSchema,
    dEuroAddress: EvmAddressSchema,
    eurUsdPriceAddress: EvmAddressSchema,
    bridges: z.array(collateralPositionsRedemptionBasketBridgeSchema).nonempty().max(16),
    ...OptionalEvmRpcFields,
    ...NonemptySourceUrlsFields,
  })
  .strict();

const collateralPositionsParamsSchema = z
  .object({
    pricesUrl: AbsoluteUrlSchema,
    otherThresholdPct: z.number().positive().optional(),
    redemptionBridge: collateralPositionsRedemptionBridgeSchema.optional(),
    redemptionBridgeBasket: collateralPositionsRedemptionBridgeBasketSchema.optional(),
  })
  .strict()
  .refine((params) => !(params.redemptionBridge && params.redemptionBridgeBasket), {
    message: "redemptionBridge and redemptionBridgeBasket are mutually exclusive",
  });

const resupplyUnderlyingSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const resupplyPairSchema = z
  .object({
    key: z.string(),
    ...EvmAddressFields,
  })
  .strict();

const resupplyPairsParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    redemptionHandlerAddress: EvmAddressSchema.optional(),
    pairs: z.array(resupplyPairSchema).min(1),
    underlyings: z.array(resupplyUnderlyingSchema).min(1),
  })
  .strict();

const liquityNativeActivePoolParamsSchema = z
  .object({
    activePoolAddress: EvmAddressSchema,
    collateralLabel: z.string(),
    collateralRisk: LiveReserveRiskSchema,
    collateralDecimals: z.number().int().nonnegative(),
    debtSelector: EvmSelectorSchema,
    debtDecimals: z.number().int().nonnegative().optional(),
    collateralBalanceSelector: EvmSelectorSchema,
    priceFeedAddress: EvmAddressSchema,
    priceSelector: EvmSelectorSchema,
    priceDecimals: z.number().int().nonnegative().optional(),
    troveManagerAddress: EvmAddressSchema,
    tcrSelector: EvmSelectorSchema,
    mcrSelector: EvmSelectorSchema,
    borrowerOperationsAddress: EvmAddressSchema.optional(),
    redemptionRateSelector: EvmSelectorSchema.optional(),
    redemptionRateDecimals: z.number().int().nonnegative().optional(),
    // Loans that mint the coin outside the Troves (Mezo MUSD).
    issuance: z
      .object({
        tokenAddress: EvmAddressSchema,
        protocolLoanAddress: EvmAddressSchema,
        stabilityPoolAddress: EvmAddressSchema,
        enclaveDebtManagerAddress: EvmAddressSchema,
        enclavePositionIds: z.array(z.string().regex(/^0x[0-9a-f]{64}$/)).min(1),
      })
      .strict()
      .optional(),
    redemption: z.object({ sortedTrovesAddress: EvmAddressSchema }).strict().optional(),
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

// A branch price reference is either an on-chain token, named by its 20-byte
// EVM address, or a CoinGecko market id under the reserved `coingecko` chain.
// The address shape therefore depends on the chain and cannot be pinned by a
// single regex.
const COINGECKO_PRICE_CHAIN = "coingecko";

const priceTokenRefSchema = z
  .object({
    chain: z.string(),
    address: z.string().min(1),
  })
  .strict()
  .superRefine((ref, ctx) => {
    if (ref.chain === COINGECKO_PRICE_CHAIN) return;
    if (!EVM_ADDRESS_PATTERN.test(ref.address)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["address"],
        message: `price token address on chain "${ref.chain}" must be a 20-byte EVM address`,
      });
    }
  });

const evmBranchBalanceBranchSchema = z
  .object({
    /** Reviewed 1:1 conversion for underlying/cross-chain price substitution. */
    underlyingPrice1to1: z.literal(true).optional(),
    chain: z.string().min(1).optional(),
    balanceRead: z.object({
      contract: EvmAddressSchema,
      selector: EvmSelectorSchema,
      args: z.array(EvmWordSchema).optional(),
    }).strict().optional(),
    receipt: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("compound-v2"),
        exchangeRateSelector: EvmSelectorSchema.optional(),
      }).strict(),
      z.object({
        kind: z.literal("backing-ratio-vault"),
        vault: EvmAddressSchema,
      }).strict(),
    ]).optional(),
    name: z.string(),
    holder: EvmAddressSchema,
    token: z
      .object({
        chain: z.string(),
        ...EvmAddressFields,
        decimals: z.number().int().nonnegative(),
      })
      .strict(),
    priceToken: priceTokenRefSchema.optional(),
    ...TrackedExposureFields,
    priceUsd: z.number().positive().optional(),
    /** Own-liability lending claims are observed, never credited as independent backing. */
    unclassifiedSelfReferential: z.literal(true).optional(),
  })
  .strict();

const evmBranchBalancesParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    branches: z.array(evmBranchBalanceBranchSchema).min(1),
    census: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("reviewed-roster"),
        reviewedAt: StrictIsoDateSchema,
        ...RequiredSourceUrlsFields,
      }).strict(),
      z.object({
        kind: z.literal("onchain-registry"),
        contract: EvmAddressSchema,
        selector: EvmSelectorSchema,
        maxAssets: z.number().int().positive().max(128),
        /** Registry entries identify reserve tokens unless it enumerates holders/vaults. */
        identity: z.enum(["token", "holder"]).optional(),
      }).strict(),
    ]).optional(),
    /** Token-address price getter, read at the balance observation's pinned block. */
    priceOracle: z.object({
      contract: EvmAddressSchema,
      selector: EvmSelectorSchema,
      decimals: z.number().int().nonnegative().max(36),
    }).strict().optional(),
    ...OptionalSourceUrlsFields,
    redemptionRateProbe: redemptionRateProbeSchema.optional(),
    /**
     * When provided, the adapter calls `debtSelector` on `debtContract` (or the
     * first branch's holder if omitted) to fetch a system-wide debt/supply total
     * and emits `collateralizationRatio` in metadata.
     */
    debtSelector: EvmSelectorSchema.optional(),
    debtContract: EvmAddressSchema.optional(),
    debtDecimals: z.number().int().nonnegative().optional(),
    redemptionCapacity: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("nest-instant-redeem"),
        nestVault: EvmAddressSchema,
        complianceProxy: EvmAddressSchema,
        ...RequiredSourceUrlsFields,
      }).strict(),
      z.object({
        kind: z.literal("honey-factory-vaults"),
        factoryAddress: EvmAddressSchema,
        expectedHoneyAddress: EvmAddressSchema,
        maxAssets: z.number().int().positive().max(32),
        stableAssets: z
          .array(
            z
              .object({
                ...EvmAddressFields,
                decimals: z.number().int().nonnegative().max(36),
              })
              .strict(),
          )
          .min(1)
          .max(32),
        ...RequiredSourceUrlsFields,
      })
      .strict()
      .superRefine((params, ctx) => {
        const addresses = new Set<string>();
        params.stableAssets.forEach((asset, index) => {
          const address = asset.address.toLowerCase();
          if (addresses.has(address)) {
            ctx.addIssue({
              code: "custom",
              path: ["stableAssets", index, "address"],
              message: `Duplicate stable asset: ${asset.address}`,
            });
          }
          addresses.add(address);
        });
      }),
      z.object({
        kind: z.literal("nexus-pool-one-token"),
        poolAddress: EvmAddressSchema,
        lpTokenAddress: EvmAddressSchema,
        lpDecimals: z.number().int().nonnegative().max(18),
        outputTokenIndex: z.number().int().nonnegative().max(16),
        outputTokenAddress: EvmAddressSchema,
        outputDecimals: z.number().int().nonnegative().max(18),
        outputAssetId: z.string().trim().min(1),
        maxCostBps: z.number().finite().positive().max(10_000).default(200),
        minProbeTokens: z.number().int().positive().default(100),
        ...RequiredSourceUrlsFields,
      }).strict(),
      z.object({
        kind: z.literal("usdn-imbalance-headroom"),
        protocolAddress: EvmAddressSchema,
        expectedAssetAddress: EvmAddressSchema,
        assetDecimals: z.number().int().nonnegative().max(18),
        outputAssetId: z.string().trim().min(1),
        ...RequiredSourceUrlsFields,
      }).strict(),
    ]).optional(),
  })
  .strict();

const liquityV2MechanismMetricsBranchSchema = z
  .object({
    name: z.string().min(1),
    troveManagerAddress: EvmAddressSchema,
    stabilityPoolAddress: EvmAddressSchema,
  })
  .strict();

const liquityV2MechanismMetricsSchema = z
  .object({
    supplyTokenAddress: EvmAddressSchema,
    branchPriceSelector: EvmSelectorSchema.optional(),
    stabilityPoolDepositsSelector: EvmSelectorSchema,
    maxSupplyDebtDivergencePct: z.number().finite().nonnegative().optional(),
    branches: z.array(liquityV2MechanismMetricsBranchSchema).min(1),
  })
  .strict();

const liquityV2BranchesParamsSchema = evmBranchBalancesParamsSchema
  .extend({
    branches: z.array(evmBranchBalanceBranchSchema.extend({
      /** Only reviewed plain tokens bypass ERC4626 identity/conversion reads. */
      kind: z.enum(["plain-token", "erc4626"]).optional(),
      /** Holds the collateral and debt of liquidated Troves until they are redistributed. */
      defaultPoolAddress: EvmAddressSchema.optional(),
    }).strict()).min(1),
    shutdownSelector: EvmSelectorSchema.optional(),
    mechanismMetrics: liquityV2MechanismMetricsSchema.optional(),
  })
  .strict()
  .superRefine((params, ctx) => {
    if (!params.mechanismMetrics) return;

    const reserveNames = new Set(params.branches.map((branch) => branch.name));
    const metricNames = new Set<string>();
    for (const [index, branch] of params.mechanismMetrics.branches.entries()) {
      if (metricNames.has(branch.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["mechanismMetrics", "branches", index, "name"],
          message: `Duplicate mechanism-metrics branch: ${branch.name}`,
        });
      }
      metricNames.add(branch.name);
      if (!reserveNames.has(branch.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["mechanismMetrics", "branches", index, "name"],
          message: `Unknown reserve branch: ${branch.name}`,
        });
      }
    }

    for (const [index, branch] of params.branches.entries()) {
      if (!metricNames.has(branch.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["branches", index, "name"],
          message: `Missing mechanism-metrics binding for reserve branch: ${branch.name}`,
        });
      }
    }
  });

const liquityV1ParamsSchema = z
  .object({
    troveManagerAddress: EvmAddressSchema,
    slice: reserveSliceDescriptorSchema,
    ...OptionalEvmRpcFields,
    redemptionRateProbe: redemptionRateProbeSchema.optional(),
  })
  .strict();

const yamatoParamsSchema = z
  .object({
    yamatoAddress: EvmAddressSchema,
    priceFeedAddress: EvmAddressSchema.optional(),
    slice: reserveSliceDescriptorSchema.optional(),
    ...OptionalEvmRpcFields,
  })
  .strict();

export const CDP_AND_BRANCH_PARAMS = {
  "moc-doc": requiredParams(mocDocParamsSchema),
  "moc-v3-buckets": requiredParams(mocV3BucketsParamsSchema),
  "collateral-positions-api": requiredParams(collateralPositionsParamsSchema),
  "evm-branch-balances": requiredParams(evmBranchBalancesParamsSchema),
  fx: optionalParams(fxParamsSchema),
  "liquity-v1": requiredParams(liquityV1ParamsSchema),
  "liquity-native-active-pool": requiredParams(liquityNativeActivePoolParamsSchema),
  "liquity-v2-branches": requiredParams(liquityV2BranchesParamsSchema),
  "resupply-pairs": requiredParams(resupplyPairsParamsSchema),
  yamato: requiredParams(yamatoParamsSchema),
} as const;
