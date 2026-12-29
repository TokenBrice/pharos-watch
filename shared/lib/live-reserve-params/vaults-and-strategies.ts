import { z } from "zod";
import { RedemptionHolderEligibilitySchema } from "../../types/redemption";
import { ReserveAssetClassSchema, ReserveRiskFactorSchema } from "../../types/reserves";
import {
  AbsoluteUrlSchema,
  EvmAddressFields,
  EvmAddressSchema,
  LiveReserveDependencyTypeSchema,
  LiveReserveRiskSchema,
  OptionalEvmRpcFields,
  OptionalSourceUrlsFields,
  RequiredSourceUrlsFields,
  TrackedExposureFields,
  optionalParams,
  requiredParams,
} from "./shared";

const capVaultAssetSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
    priceUsd: z.number().positive().optional(),
    /** Splits the vault's accounting balance into loans, idle units and reviewed yield strategies. */
    deployment: z
      .object({
        reserveVault: EvmAddressSchema,
        loans: z.object({ name: z.string(), risk: LiveReserveRiskSchema }).strict(),
        strategies: z
          .array(z.object({
            ...EvmAddressFields,
            holding: EvmAddressSchema,
            name: z.string(),
            ...TrackedExposureFields,
          }).strict())
          .min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

const capVaultParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    assets: z.array(capVaultAssetSchema).optional(),
  })
  .strict();

const reserveProtocolDtfAssetSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
    blacklistable: z.boolean().optional(),
  })
  .strict();

const reserveProtocolDtfParamsSchema = z
  .object({
    assets: z.array(reserveProtocolDtfAssetSchema).optional(),
    ...OptionalEvmRpcFields,
  })
  .strict();

const xdaiBridgeParamsSchema = z
  .object({
    foreignBridgeAddress: EvmAddressSchema,
    homeBridgeAddress: EvmAddressSchema,
    blockRewardAddress: EvmAddressSchema,
    usdsDepositContractAddress: EvmAddressSchema,
    usdsAddress: EvmAddressSchema,
    susdsAddress: EvmAddressSchema,
    daiAddress: EvmAddressSchema,
    sdaiAddress: EvmAddressSchema,
    ethereumRpcUrl: AbsoluteUrlSchema.optional(),
    ethereumFallbackRpcUrl: AbsoluteUrlSchema.optional(),
    gnosisRpcUrl: AbsoluteUrlSchema.optional(),
    gnosisFallbackRpcUrl: AbsoluteUrlSchema.optional(),
    finalityTag: z.enum(["safe", "finalized"]).optional(),
    maxBlockAgeSec: z.number().int().positive().optional(),
    maxFutureBlockSkewSec: z.number().int().nonnegative().optional(),
    crossChainSkewWarningSec: z.number().int().nonnegative().optional(),
    maxCrossChainSkewSec: z.number().int().positive().optional(),
    coverageShortfallWarningRatio: z.number().finite().positive().max(1).optional(),
    surplusWarningRatio: z.number().finite().gt(1).optional(),
    maxSurplusRatio: z.number().finite().gt(1).optional(),
    legacyWarningPct: z.number().finite().nonnegative().optional(),
    legacyMaterialityPct: z.number().finite().positive().max(100).optional(),
    maxWithdrawDivergencePct: z.number().finite().nonnegative().max(100).optional(),
    ...OptionalSourceUrlsFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    if (
      params.crossChainSkewWarningSec != null &&
      params.maxCrossChainSkewSec != null &&
      params.crossChainSkewWarningSec > params.maxCrossChainSkewSec
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["crossChainSkewWarningSec"],
        message: "crossChainSkewWarningSec must be less than or equal to maxCrossChainSkewSec",
      });
    }
    if (
      params.surplusWarningRatio != null &&
      params.maxSurplusRatio != null &&
      params.surplusWarningRatio > params.maxSurplusRatio
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["surplusWarningRatio"],
        message: "surplusWarningRatio must be less than or equal to maxSurplusRatio",
      });
    }
    if (
      params.legacyWarningPct != null &&
      params.legacyMaterialityPct != null &&
      params.legacyWarningPct > params.legacyMaterialityPct
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["legacyWarningPct"],
        message: "legacyWarningPct must be less than or equal to legacyMaterialityPct",
      });
    }
  });

// A Monolith Lender instance owns one immutable reserve roster: the collateral
// token and the PSM asset/vault pair. Every address, label and classification is
// reviewed config, so one adapter can bind another instance (invUSD) without
// code changes. `psmAssetUnitValueUsd` is the reviewed par value of one whole PSM
// asset unit: the sell rail pays it 1:1 and the adapter never looks up a price.
const monolithLenderCollateralSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative().max(36),
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const monolithLenderPsmAssetSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative().max(36),
    name: z.string(),
  })
  .strict();

const monolithLenderPsmVaultSchema = z
  .object({
    ...EvmAddressFields,
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const monolithLenderParamsSchema = z
  .object({
    lenderAddress: EvmAddressSchema,
    collateral: monolithLenderCollateralSchema,
    psmAsset: monolithLenderPsmAssetSchema,
    psmVault: monolithLenderPsmVaultSchema,
    psmAssetUnitValueUsd: z.number().finite().positive().max(10),
    /** Canonical tracked id the PSM sell pays out, emitted as the route output identity. */
    redemptionOutputAssetKey: z.string().trim().min(1),
    ...RequiredSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

const originVaultAssetSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative(),
    name: z.string(),
    ...TrackedExposureFields,
  })
  .strict();

const originVaultCurveAmoStrategySchema = z
  .object({
    strategyAddress: EvmAddressSchema,
    assetAddress: EvmAddressSchema,
  })
  .strict();

const originVaultBalancesParamsSchema = z
  .object({
    vaultAddress: EvmAddressSchema,
    ...OptionalEvmRpcFields,
    assets: z.array(originVaultAssetSchema).min(1),
    curveAmoStrategies: z.array(originVaultCurveAmoStrategySchema).min(1).optional(),
  })
  .strict();

// The credit receivable a `IdleCDOEpochVariant` vault holds is not a tracked
// asset and must never carry a `coinId`: linking it to the deposit token would
// present a single-obligor loan as that token's own reserves. The classification
// (asset class, obligor, risk factors) is reviewed curation and therefore
// config-owned; the *sizing* is always read on-chain.
const idleCdoCreditSliceSchema = z
  .object({
    sourceKey: z.string().trim().min(3),
    name: z.string().trim().min(1),
    risk: LiveReserveRiskSchema,
    assetClass: ReserveAssetClassSchema,
    issuerOrObligor: z.string().trim().min(1),
    riskFactors: z.array(ReserveRiskFactorSchema).min(1),
  })
  .strict();

// Emitted only when the CDO actually holds an unlent underlying balance. The
// adapter never synthesises this slice from NAV.
const idleCdoUnlentSliceSchema = z
  .object({
    sourceKey: z.string().trim().min(3),
    name: z.string().trim().min(1),
    risk: LiveReserveRiskSchema,
    coinId: z.string().trim().min(1),
    depType: LiveReserveDependencyTypeSchema.optional(),
    assetClass: ReserveAssetClassSchema.optional(),
    issuerOrObligor: z.string().trim().min(1).optional(),
    riskFactors: z.array(ReserveRiskFactorSchema).min(1).optional(),
    blacklistable: z.boolean().optional(),
  })
  .strict();

const idleCdoEpochVariantParamsSchema = z
  .object({
    cdoAddress: EvmAddressSchema,
    tranche: z.enum(["AA", "BB"]),
    underlyingAddress: EvmAddressSchema,
    underlyingDecimals: z.number().int().nonnegative(),
    // A structural single-tranche vault has no junior (BB) capital by design.
    // Declaring `false` records the missing junior as an `info` risk fact
    // instead of a data-quality `degraded` warning; the first-loss reality is
    // already carried on the slice's `risk` and `riskFactors`.
    expectJuniorTranche: z.boolean().default(true),
    creditSlice: idleCdoCreditSliceSchema,
    unlentSlice: idleCdoUnlentSliceSchema,
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
  })
  .strict();

const makinaStrategyParamsSchema = z
  .object({
    allocationsUrl: AbsoluteUrlSchema,
    machineAddress: EvmAddressSchema,
    asyncRedeemerAddress: EvmAddressSchema.optional(),
    accountingTokenSymbol: z.string().min(1).optional(),
    accountingTokenDecimals: z.number().int().nonnegative().max(36).optional(),
    otherThresholdPct: z.number().positive().max(20).optional(),
    reconciliationTolerancePct: z.number().positive().max(5).optional(),
  })
  .strict();

const ghoGsmModuleSchema = z
  .object({
    ...EvmAddressFields,
    facilitatorAddress: EvmAddressSchema,
    label: z.string(),
    coinId: z.string().optional(),
    depType: LiveReserveDependencyTypeSchema.optional(),
    risk: LiveReserveRiskSchema.optional(),
  })
  .strict();

const ghoParamsSchema = z
  .object({
    ...OptionalEvmRpcFields,
    gsmModules: z.array(ghoGsmModuleSchema).min(1),
    ghoTokenAddress: EvmAddressSchema.optional(),
    /** Contracts holding minted but unissued GHO. A remote entry adds the stability
     *  module that issues from it, so the parent's bucket splits into the two. */
    ghoReserves: z.array(z.object({
      ...EvmAddressFields,
      facilitatorAddress: EvmAddressSchema,
      remote: z.object({
        chain: z.string().trim().min(1),
        ghoTokenAddress: EvmAddressSchema,
        gsm: ghoGsmModuleSchema.omit({ facilitatorAddress: true }),
        ...OptionalEvmRpcFields,
      }).strict().optional(),
    }).strict()).min(1).optional(),
  })
  .strict();

// Reviewed USDm output pools; identities and native units are checked live.
const usdxlFacilitatorsParamsSchema = z
  .object({
    tokenAddress: EvmAddressSchema,
    stabilityModule: z.object({
      ...EvmAddressFields,
      name: z.string(),
      risk: LiveReserveRiskSchema,
      coinId: z.string(),
      depType: LiveReserveDependencyTypeSchema,
      underlyingAddress: EvmAddressSchema,
      underlyingDecimals: z.number().int().nonnegative().max(18),
      issuerOrObligor: z.string(),
    }).strict(),
    loans: z.object({
      facilitatorAddress: EvmAddressSchema,
      name: z.string(),
      risk: LiveReserveRiskSchema,
      issuerOrObligor: z.string(),
    }).strict(),
    /** Registered facilitators with nothing outstanding; their issuance would show as unknown. */
    otherFacilitators: z.array(EvmAddressSchema),
    ...OptionalEvmRpcFields,
  })
  .strict();

const parallelizerBalanceAssetSchema = z
  .object({
    ...EvmAddressFields,
    decimals: z.number().int().nonnegative().max(36),
    name: z.string().min(1),
    ...TrackedExposureFields,
  })
  .strict();

const parallelizerBalanceDeploymentSchema = z
  .object({
    chain: z.string().min(1),
    vaultAddress: EvmAddressSchema,
    expectedTokenP: EvmAddressSchema,
    rpcUrl: AbsoluteUrlSchema,
    fallbackRpcUrl: AbsoluteUrlSchema.optional(),
    assets: z.array(parallelizerBalanceAssetSchema).min(1),
  })
  .strict();

const parallelizerBalancesParamsSchema = z
  .object({
    deployments: z.array(parallelizerBalanceDeploymentSchema).min(1).max(8),
    ...RequiredSourceUrlsFields,
    holderEligibility: RedemptionHolderEligibilitySchema.optional(),
    settlementDelaySec: z.number().int().nonnegative().optional(),
  })
  .strict();

// Reviewed strategy metadata is keyed by chain plus adapter address. targetGetter
// names the immutable on that strategy type that returns the position it holds;
// the adapter verifies it against targetAddress on every run. A Morpho Blue market
// strategy additionally pins marketId, the bytes32 market its morpho() lending
// position is held in.
const alchemixMytStrategySchema = z
  .object({
    address: EvmAddressSchema,
    targetGetter: z.enum(["vault()", "aToken()", "siUSD()", "autoVault()", "morpho()"]),
    targetAddress: EvmAddressSchema,
    marketId: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "marketId must be a 32-byte hex word").optional(),
    name: z.string().min(1),
    ...TrackedExposureFields,
  })
  .strict();

const alchemixMytDeploymentSchema = z
  .object({
    chain: z.string().regex(/^[a-z0-9-]+$/, "deployment chain must be a lowercase chain id"),
    alchemistAddress: EvmAddressSchema,
    vaultAddress: EvmAddressSchema,
    transmuterAddress: EvmAddressSchema,
    assetAddress: EvmAddressSchema,
    assetDecimals: z.number().int().nonnegative().max(36),
    rpcUrl: AbsoluteUrlSchema,
    fallbackRpcUrl: AbsoluteUrlSchema.optional(),
    idle: z.object({ name: z.string().min(1), ...TrackedExposureFields }).strict(),
    // Matches MAX_ADAPTERS_PER_VAULT in alchemix-myt.ts, above which the adapter fails closed.
    strategies: z.array(alchemixMytStrategySchema).max(16),
  })
  .strict()
  .superRefine((deployment, ctx) => {
    const addresses = deployment.strategies.map((strategy) => strategy.address.toLowerCase());
    if (new Set(addresses).size !== addresses.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["strategies"], message: "strategy addresses must be unique within a deployment" });
    }
    // A coinId without a depType is dropped downstream, so the pair is all or nothing.
    for (const [path, entry] of [["idle", deployment.idle], ...deployment.strategies.map((strategy, index) => [`strategies.${index}`, strategy] as const)] as const) {
      if ((entry.coinId == null) !== (entry.depType == null)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: path.split("."), message: "coinId and depType must be set together" });
      }
    }
    // Only a Morpho Blue market strategy carries a market, and it must pin one.
    deployment.strategies.forEach((strategy, index) => {
      if ((strategy.targetGetter === "morpho()") !== (strategy.marketId != null)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["strategies", index], message: "marketId must accompany the morpho() target getter" });
      }
    });
  });

const alchemixMytParamsSchema = z
  .object({
    deployments: z.array(alchemixMytDeploymentSchema).min(1).max(8),
    ...RequiredSourceUrlsFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    const chains = params.deployments.map((deployment) => deployment.chain);
    if (new Set(chains).size !== chains.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["deployments"], message: "deployment chains must be unique" });
    }
  });

export const VAULTS_AND_STRATEGIES_PARAMS = {
  "cap-vault": optionalParams(capVaultParamsSchema),
  "parallelizer-balances": requiredParams(parallelizerBalancesParamsSchema),
  "alchemix-myt": requiredParams(alchemixMytParamsSchema),
  "xdai-bridge": requiredParams(xdaiBridgeParamsSchema),
  gho: requiredParams(ghoParamsSchema),
  "idle-cdo-epoch-variant": requiredParams(idleCdoEpochVariantParamsSchema),
  "makina-strategy": requiredParams(makinaStrategyParamsSchema),
  "monolith-lender": requiredParams(monolithLenderParamsSchema),
  "origin-vault-balances": requiredParams(originVaultBalancesParamsSchema),
  "reserve-protocol-dtf": optionalParams(reserveProtocolDtfParamsSchema),
  "usdxl-facilitators": requiredParams(usdxlFacilitatorsParamsSchema),
} as const;
