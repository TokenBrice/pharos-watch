import { z } from "zod";
import {
  AbsoluteUrlSchema,
  EvmAddressFields,
  EvmAddressSchema,
  LiveReserveRiskSchema,
  OptionalEvmRpcFields,
  OptionalSourceUrlsFields,
  SolanaAddressSchema,
  depTypeRecordSchema,
  optionalParams,
  requiredParams,
  reserveSliceDescriptorSchema,
  riskRecordSchema,
  stringRecordSchema,
} from "./shared";

// USDD publishes one latest-collateral feed per chain; the whole-coin book must
// sum every configured chain instead of publishing the primary chain alone.
const usddDataPlatformParamsSchema = z.object({
  additionalCollateralUrls: z.array(AbsoluteUrlSchema).min(1).optional(),
}).strict();

const hyloSolanaParamsSchema = z.object({
  program: SolanaAddressSchema,
  state: SolanaAddressSchema,
  registry: SolanaAddressSchema,
  hyusdMint: SolanaAddressSchema,
  solOracle: SolanaAddressSchema,
  usdcPair: SolanaAddressSchema,
  usdcVault: SolanaAddressSchema,
  usdcMint: SolanaAddressSchema,
  lsts: z.array(z.object({
    mint: SolanaAddressSchema, name: z.string().min(1),
    priceChain: z.string().min(1), priceAddress: z.string().min(1),
  }).strict()).min(1).max(16),
  exoPairs: z.array(z.object({
    pair: SolanaAddressSchema, vault: SolanaAddressSchema, mint: SolanaAddressSchema,
    oracle: SolanaAddressSchema, feedId: z.string().regex(/^[0-9a-f]{64}$/),
    pool: z.enum(["cbbtc-pool", "hype-pool", "zec-pool", "onyc-pool"]), name: z.string().min(1),
    priceChain: z.enum(["coingecko", "solana"]).optional(),
    priceAddress: z.string().min(1),
  }).strict()).length(4).refine((pairs) => new Set(pairs.map((pair) => pair.pool)).size === pairs.length),
  inactiveExoPairs: z.array(SolanaAddressSchema).max(16),
}).strict();

const accountableParamsSchema = z
  .object({
    bucket: z
      .enum([
        "type",
        "reserves_split",
        "deployment",
        "type_split",
        "stablecoin_split",
        "exposure_split",
        "protocol_split",
      ])
      .optional(),
    /** Which composition source to read. `reserves-types` (default) selects a sub-bucket under
     *  `data.reserves` via `bucket`; `asset-breakdown` reads the root-level `data.assetBreakdown`
     *  category tree instead, for feeds whose composition is not published under `reserves`. */
    layout: z.enum(["reserves-types", "asset-breakdown"]).optional(),
    riskMap: riskRecordSchema.optional(),
    renameMap: stringRecordSchema.optional(),
    sourceKeyMap: stringRecordSchema.optional(),
    coinIdMap: stringRecordSchema.optional(),
    depTypeMap: depTypeRecordSchema.optional(),
    totalReservesExcludeBuckets: z.array(z.string().min(1)).optional(),
    maxUnattributedResidualShare: z.number().finite().positive().max(1).optional(),
    accountingMode: z.literal("apyx-net-external-reserves").optional(),
  })
  .strict().refine((params) => params.maxUnattributedResidualShare == null
    || (params.bucket === "exposure_split" && params.layout !== "asset-breakdown"),
  "Unattributed residual admission requires exposure_split");

const btcfiParamsSchema = z
  .object({
    handlersUrl: AbsoluteUrlSchema,
  })
  .strict();

const hiveHbdProtocolParamsSchema = z
  .object({
    chain: z.literal("hive-mainnet"),
    hardfork: z.literal("hf26-plus"),
    treasuryAccount: z.literal("hive.fund"),
  })
  .strict();

const ethenaWhitelabelParamsSchema = z
  .object({
    stablecoin: z.string().min(1),
  })
  .strict();

const jupusdParamsSchema = z
  .object({
    snapshotsUrl: AbsoluteUrlSchema.optional(),
    oracleUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

// Broker-pool redemption: the coin's own token trades against a stable/USDm
// counter asset in a Mento V2 BiPoolManager pool. `pools` names the token pair;
// the adapter enumerates BiPoolManager.getExchangeIds()/getPoolExchange() at
// runtime and matches by these addresses rather than hardcoding exchangeIds.
const mentoBrokerPoolCounterAssetSchema = z
  .object({
    ...EvmAddressFields,
    label: z.string().optional(),
  })
  .strict();

const mentoBrokerPoolEntrySchema = z
  .object({
    selfTokenAddress: EvmAddressSchema,
    counterAsset: mentoBrokerPoolCounterAssetSchema,
  })
  .strict();

const mentoBrokerPoolRedemptionParamsSchema = z
  .object({
    kind: z.literal("broker-pool"),
    pools: z.array(mentoBrokerPoolEntrySchema).min(1),
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

// Liquity-v2-fork CDP redemption (GBPm/mento-protocol/bold): capacity reads
// ActivePool debt against the CDP's own token total supply.
const mentoLiquityV2CrRedemptionParamsSchema = z
  .object({
    kind: z.literal("liquity-v2-cr"),
    collateralRegistryAddress: EvmAddressSchema,
    troveManagerAddress: EvmAddressSchema,
    activePoolAddress: EvmAddressSchema,
    tokenAddress: EvmAddressSchema,
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

const mentoFpmmPoolsRedemptionParamsSchema = z.object({
  kind: z.literal("fpmm-pools"),
  selfTokenAddress: EvmAddressSchema,
  selfDecimals: z.number().int().nonnegative().max(36),
  pools: z.array(z.object({
    poolAddress: EvmAddressSchema,
    counterAsset: z.object({
      address: EvmAddressSchema,
      decimals: z.number().int().nonnegative().max(36),
      assetId: z.string().trim().min(1).optional(),
      /** Mento oracle feed that prices a non-dollar output token's currency in USD. */
      usdRate: z.object({ oracleAddress: EvmAddressSchema, feedAddress: EvmAddressSchema }).strict().optional(),
    }).strict(),
  }).strict()).min(1).max(2),
  ...OptionalSourceUrlsFields,
}).strict();

const mentoRedemptionParamsSchema = z.discriminatedUnion("kind", [
  mentoBrokerPoolRedemptionParamsSchema,
  mentoLiquityV2CrRedemptionParamsSchema,
  mentoFpmmPoolsRedemptionParamsSchema,
]);

const mentoParamsSchema = z
  .object({
    cdpStablecoin: z.enum(["GBPm", "JPYm", "CHFm"]).optional(),
    cdpSystem: z.object({
      activePoolAddress: EvmAddressSchema,
      defaultPoolAddress: EvmAddressSchema,
      collateralTokenAddress: EvmAddressSchema,
      troveManagerAddress: EvmAddressSchema,
    }).strict().optional(),
    redemption: mentoRedemptionParamsSchema.optional(),
  })
  .strict();

// A 100% parent-inheritance claim must not be repointable by a catalog edit alone.
// A genuine Initia object migration therefore requires a code change and review.
const initiaWrapperVaultParamsSchema = z
  .object({
    lcdUrl: AbsoluteUrlSchema,
    // Reviewed LCD transport list (1-3). The first entry must repeat `lcdUrl`
    // exactly; failover is transport-only and every endpoint must prove the
    // reviewed chain id before its reads are used.
    lcdUrls: z.array(AbsoluteUrlSchema).min(1).max(3).optional(),
    chainId: z.literal("interwoven-1").optional(),
    iusdDenom: z.literal("move/6c69733a9e722f3660afb524f89fce957801fa7e4408b8ef8fe89db9627b570e"),
    iusdMetadataAddress: z.literal("0x6c69733a9e722f3660afb524f89fce957801fa7e4408b8ef8fe89db9627b570e"),
    vaultOwnerAddress: z.literal("0xfd6a07594842ac5d7501ff55243aff06e4f991f320828be05a4590970145e90a"),
    vaultModuleAddress: z.literal("0x2981d7952151389d3820c4d4e2602e6ce4e8df7c2675ef88626efa110fa20aa6"),
    collateralDenom: z.literal("ibc/A64E1233F240D4B886413A12CF0300D6EC6FA0554DBD176119C399D0E2CA8048"),
    collateralMetadataAddress: z.literal("0xed4aede44bd700d6d6143a203b2e92e0875eb6949999927cb4445dadfb9502a6"),
    collateralMetadataDecimals: z.literal(0),
    expectedBaseTokenCount: z.literal(2),
    secondaryBaseTokenMetadataAddresses: z.tuple([
      z.literal("0x8078cf9fee50e15069402e9d1d9db70b28fc0d5197d79e8a2b41e2ade432efef"),
    ]),
    decimals: z.literal(6),
    slice: reserveSliceDescriptorSchema.extend({
      coinId: z.literal("usdc-circle"),
      risk: z.literal("low"),
      depType: z.literal("wrapper"),
    }),
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.lcdUrls === undefined) return;
    if (params.chainId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["chainId"],
        message: "chainId is required when lcdUrls is present",
      });
    }
    if (new Set(params.lcdUrls).size !== params.lcdUrls.length) {
      ctx.addIssue({
        code: "custom",
        path: ["lcdUrls"],
        message: "lcdUrls must not repeat an endpoint",
      });
    }
    if (params.lcdUrls[0] !== params.lcdUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["lcdUrls"],
        message: "lcdUrls[0] must equal lcdUrl",
      });
    }
  });

// XPR Network (Antelope) account reads: token supply from one contract's
// currency stats plus the treasury account's balances on the balance contract.
// Each `slices` entry names one measured balance symbol; anything of the supply
// the measured balances do not cover is published as the configured unknown
// slice with an explicit unknownExposurePct, never silently dropped.
const xprAccountBalanceSliceSchema = z
  .object({
    symbol: z.string().trim().min(1),
    /** Token contract holding this balance when it is not `balanceCode`. */
    code: z.string().trim().min(1).max(12).optional(),
    /** No independent price: the quantity is named, never counted as backing. */
    unvalued: z.literal(true).optional(),
    name: z.string(),
    risk: LiveReserveRiskSchema,
  })
  .strict();

const xprAccountBalancesParamsSchema = z
  .object({
    treasuryAccount: z.string().trim().min(1).max(12),
    balanceCode: z.string().trim().min(1).max(12),
    supplyCode: z.string().trim().min(1).max(12),
    supplySymbol: z.string().trim().min(1),
    slices: z.array(xprAccountBalanceSliceSchema).min(1),
    unknownSlice: z
      .object({
        name: z.string(),
        risk: LiveReserveRiskSchema,
      })
      .strict(),
  })
  .strict()
  .superRefine((params, ctx) => {
    const symbols = new Set<string>();
    for (const [index, slice] of params.slices.entries()) {
      if (symbols.has(slice.symbol)) {
        ctx.addIssue({
          code: "custom",
          path: ["slices", index, "symbol"],
          message: `duplicate measured symbol "${slice.symbol}"`,
        });
      }
      symbols.add(slice.symbol);
    }
  });

export const PROTOCOL_DASHBOARD_PARAMS = {
  "hylo-solana": requiredParams(hyloSolanaParamsSchema),
  accountable: optionalParams(accountableParamsSchema),
  btcfi: requiredParams(btcfiParamsSchema),
  "ethena-whitelabel": requiredParams(ethenaWhitelabelParamsSchema),
  "xpr-account-balances": requiredParams(xprAccountBalancesParamsSchema),
  "hive-hbd-protocol": requiredParams(hiveHbdProtocolParamsSchema),
  "initia-wrapper-vault": requiredParams(initiaWrapperVaultParamsSchema),
  jupusd: optionalParams(jupusdParamsSchema),
  mento: optionalParams(mentoParamsSchema),
  "usdd-data-platform": optionalParams(usddDataPlatformParamsSchema),
} as const;
