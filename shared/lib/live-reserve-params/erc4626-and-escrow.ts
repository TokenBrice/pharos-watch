import { z } from "zod";
import { RedemptionHolderEligibilitySchema } from "../../types/redemption";
import { ReserveIntermediarySchema } from "../../types/reserves";
import { StrictIsoDateOrUtcInstantSchema } from "../../types/safety-schema-primitives";
import {
  AbsoluteUrlSchema,
  EvmAddressFields,
  EvmAddressSchema,
  EvmSelectorSchema,
  EvmWordSchema,
  NonemptySourceUrlsFields,
  OptionalEvmRpcFields,
  OptionalSourceUrlsFields,
  RequiredSourceUrlsFields,
  SolanaAddressSchema,
  TrackedExposureFields,
  optionalParams,
  requiredParams,
  reserveSliceDescriptorSchema,
} from "./shared";

const forestRoadReserveManagerParamsSchema = z.object({
  managerAddress: z.literal("0x8317736611b542ddb4a820fe344b621a904bdd48"),
  managerImplementation: z.literal("0x7bcc2b5fcedc174e1e91cc4157f7e1b453841477"),
  usdcAddress: z.literal("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
  tokenAddress: z.literal("0xcc07e7c4e5e35affd47b351e420a22c667d7f83d"),
  rpcUrl: AbsoluteUrlSchema.refine((url) => url.startsWith("https://"), "HTTPS RPC URL required").optional(),
  fallbackRpcUrl: AbsoluteUrlSchema.refine((url) => url.startsWith("https://"), "HTTPS RPC URL required").optional(),
}).strict();

const m0SolanaWrapperParamsSchema = z.object({
  program: SolanaAddressSchema,
  globalAccount: SolanaAddressSchema,
  wrapperMint: SolanaAddressSchema,
  underlyingMint: SolanaAddressSchema,
  underlyingVault: SolanaAddressSchema,
  assetLabel: z.string().min(1),
}).strict();

const usdaiProofOfReservesParamsSchema = z.object({
  anchor: z.object({
    vaultAddress: EvmAddressSchema,
    assetAddress: EvmAddressSchema,
    toleranceBps: z.number().int().min(0).max(100),
    liquidReserves: z.array(z.object({
      name: z.string().min(1),
      tokenAddress: EvmAddressSchema,
      holderAddress: EvmAddressSchema,
      decimals: z.number().int().min(0).max(18),
    }).strict()).min(1).max(4),
  }).strict().optional(),
  ...OptionalEvmRpcFields,
}).strict();

const usdaiHubParamsSchema = z
  .object({
    hubAddress: EvmAddressSchema,
    baseTokenAddress: EvmAddressSchema,
    implementationAddress: EvmAddressSchema,
    redemptionCapacity: z
      .object({
        holderEligibility: RedemptionHolderEligibilitySchema,
        ...NonemptySourceUrlsFields,
      })
      .strict(),
    ...OptionalEvmRpcFields,
  })
  .strict();

// Only the reviewed Ethereum book is admissible. There is exactly one alternative
// asset, so the config cannot duplicate a token or redirect either dependency.
const saturnPyusdx = z.literal("0xebdb0942ce16386ab90718c7bd10c91cdb66b14d");
const saturnCollateral = z.object({
  name: z.string().trim().min(1),
  risk: z.literal("low"),
  depType: z.literal("collateral"),
}).strict();
const saturnPyusdxParamsSchema = z.object({
  wrapperAddress: z.literal("0x23238f20b894f29041f48d88ee91131c395aaa71"),
  expectedImplementation: z.literal("0x496a4a33b6181f4536203488d9a05ac1429e702c"),
  underlyingToken: saturnPyusdx,
  usdcToken: z.literal("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
  decimals: z.literal(6),
  usdcCapRaw: z.literal("10000000000000"),
  slice: saturnCollateral.extend({
    coinId: z.literal("pyusd-paypal"),
    intermediary: ReserveIntermediarySchema.extend({
      kind: z.literal("wrapper-token"), label: z.literal("MoonPay PYUSDx"),
      chain: z.literal("ethereum"), contract: saturnPyusdx, verified: z.literal(true),
    }),
  }),
  usdcSlice: saturnCollateral.extend({ coinId: z.literal("usdc-circle") }),
  ...OptionalEvmRpcFields,
}).strict();

const morphoVaultV1RedemptionLiquiditySchema = z
  .object({
    source: z.literal("morpho-vault-v1"),
    chainId: z.number().int().positive(),
    apiUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

const morphoVaultV2RedemptionLiquiditySchema = z
  .object({
    source: z.literal("morpho-vault-v2"),
    chainId: z.number().int().positive(),
    apiUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

// Reviewer-asserted: the vault redeems atomically against its full ERC-4626
// backing because the underlying is released on demand from an external savings
// module (e.g. the Sky DSR pot) rather than held as an idle balance in the
// vault. Use only where the unconstrained-redemption property is verified, since
// the default idle-balance telemetry understates such vaults to ~0.
const atomicFullBackingRedemptionLiquiditySchema = z
  .object({
    source: z.literal("atomic-full-backing"),
  })
  .strict();

// Reviewer-asserted Yearn V3 multi-strategy vault path: the adapter measures
// same-run withdrawable capacity from totalIdle plus each funded strategy's
// maxRedeem(vault) value through the vault's default withdrawal queue. This is
// narrower than generic ERC-4626 NAV because strategy liquidity is re-probed on
// every reserve sync.
const yearnV3WithdrawableRedemptionLiquiditySchema = z
  .object({
    source: z.literal("yearn-v3-withdrawable"),
    settlementDelaySec: z.number().int().nonnegative().optional(),
  })
  .strict();

// Reviewer-asserted K3 sBOLD path: the vault deploys its BOLD into Liquity V2
// Stability Pools (idle balance ~0), so the adapter measures same-run
// SP-withdrawable BOLD from the vault's own calcFragments() liquid-BOLD word —
// the value _maxWithdraw caps redemptions at — instead of the idle balance,
// which understates such vaults to ~0.
const sboldSpWithdrawableRedemptionLiquiditySchema = z
  .object({
    source: z.literal("sbold-sp-withdrawable"),
  })
  .strict();

// Reviewer-pinned Sky stUSDS path: stUSDS holds its USDS in the vault while
// LSEV2-SKY-A borrowers mint fresh USDS from the Vat, so the vault balance is
// encumbered first-loss capital, not withdrawable cash. StUsds._burn() and
// maxWithdraw() permit only totalSupply*chi - (Art*rate + clip.Due()); the
// adapter reads that bound in one pinned Multicall3 wave, verifies the vault's
// immutable Vat/Jug/Clipper/ilk wiring against these reviewed values, and
// never falls back to the idle balance.
const stusdsUnusedFundsRedemptionLiquiditySchema = z
  .object({
    source: z.literal("stusds-unused-funds"),
    vatAddress: EvmAddressSchema,
    jugAddress: EvmAddressSchema,
    clipperAddress: EvmAddressSchema,
    ilk: EvmWordSchema,
  })
  .strict();

// Reviewer-pinned sfrxUSD holder route. Ethereum sfrxUSD redemptions are
// disabled locally; the active path sends shares through Frax's Ethereum hop,
// redeems against the Fraxtal MintRedeemer inventory, then returns frxUSD.
// Every mutable identity and safety bound is explicit so the observer can fail
// closed on route drift rather than falling back to the local idle balance.
const fraxtalHopWithdrawableRedemptionLiquiditySchema = z
  .object({
    source: z.literal("fraxtal-hop-withdrawable"),
    fraxtalRpcUrl: AbsoluteUrlSchema,
    maxFinalizedBlockAgeSec: z.number().int().positive(),
    maxCrossChainBlockSkewSec: z.number().int().positive(),
    remoteHopAddress: EvmAddressSchema,
    expectedRemoteHopCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdImplementationAddress: EvmAddressSchema,
    expectedEthereumSfrxUsdProxyCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdImplementationCodeHash: EvmWordSchema,
    expectedEthereumEid: z.number().int().positive(),
    expectedFraxtalEid: z.number().int().positive(),
    expectedFraxtalHopAddress: EvmAddressSchema,
    expectedEthereumFrxUsdOftAddress: EvmAddressSchema,
    expectedEthereumFrxUsdOftProxyCodeHash: EvmWordSchema,
    expectedEthereumFrxUsdOftImplementationAddress: EvmAddressSchema,
    expectedEthereumFrxUsdOftImplementationCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdOftAddress: EvmAddressSchema,
    expectedEthereumSfrxUsdOftProxyCodeHash: EvmWordSchema,
    expectedEthereumSfrxUsdOftImplementationAddress: EvmAddressSchema,
    expectedEthereumSfrxUsdOftImplementationCodeHash: EvmWordSchema,
    expectedEthereumFrxUsdAddress: EvmAddressSchema,
    expectedEthUsdFeedAddress: EvmAddressSchema,
    expectedEthUsdFeedCodeHash: EvmWordSchema,
    expectedEthUsdAggregatorAddress: EvmAddressSchema,
    expectedEthUsdAggregatorCodeHash: EvmWordSchema,
    maxEthUsdOracleAgeSec: z.number().int().positive(),
    expectedFraxtalHopCodeHash: EvmWordSchema,
    mintRedeemerProxyAddress: EvmAddressSchema,
    expectedMintRedeemerProxyCodeHash: EvmWordSchema,
    expectedMintRedeemerImplementationAddress: EvmAddressSchema,
    expectedMintRedeemerImplementationCodeHash: EvmWordSchema,
    expectedFrxUsdLockboxAddress: EvmAddressSchema,
    expectedFrxUsdLockboxProxyCodeHash: EvmWordSchema,
    expectedFrxUsdLockboxImplementationAddress: EvmAddressSchema,
    expectedFrxUsdLockboxImplementationCodeHash: EvmWordSchema,
    expectedSfrxUsdLockboxAddress: EvmAddressSchema,
    expectedSfrxUsdLockboxProxyCodeHash: EvmWordSchema,
    expectedSfrxUsdLockboxImplementationAddress: EvmAddressSchema,
    expectedSfrxUsdLockboxImplementationCodeHash: EvmWordSchema,
    expectedFraxtalFrxUsdAddress: EvmAddressSchema,
    expectedFraxtalSfrxUsdAddress: EvmAddressSchema,
    expectedVaultOracleAddress: EvmAddressSchema,
    expectedVaultOracleCodeHash: EvmWordSchema,
    maxOracleToleranceSec: z.number().int().positive(),
    maxOraclePriceDeviationBps: z.number().finite().nonnegative(),
    maxRedemptionFeeBps: z.number().finite().nonnegative(),
    ...RequiredSourceUrlsFields,
  })
  .strict();

// Reviewed attestation that a vault's non-idle `totalAssets()` is the same
// underlying asset held in the protocol position the configured `slice`
// already names, so that slice descriptor also covers the deployed share. The
// adapter then publishes one reviewed 100% slice instead of a vault-named
// high-risk remainder. Only set where the position identity is reviewed.
const erc4626DeployedExposureSchema = z
  .object({
    basis: z.string().min(20),
    reviewedAt: StrictIsoDateOrUtcInstantSchema,
    sourceUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

const erc4626SingleAssetParamsSchema = z
  .object({
    slice: reserveSliceDescriptorSchema,
    deployedExposure: erc4626DeployedExposureSchema.optional(),
    // Reviewed name for the part of totalAssets() the vault does not hold.
    unheldSliceName: z.string().trim().min(1).optional(),
    // Reviewed token balances outside totalAssets()/withdrawal accounting are
    // observations only, never holder-owned idle backing or cash capacity.
    walletCashAccounting: erc4626DeployedExposureSchema.extend({
      mode: z.literal("excluded"),
      sourceUrl: AbsoluteUrlSchema,
    }).optional(),
    // Whole-token pooled claim, not an allocation to its accounting asset.
    // Underlying observations remain contextual and look-through stays unknown.
    pooledClaim: erc4626DeployedExposureSchema.optional(),
    // Reviewed contract that takes the vault's idle assets and holds the backing
    // as one ERC-4626 token. The role read binds the holder to this vault.
    deployedHolding: z.object({
      holder: EvmAddressSchema,
      takerRole: z.string().regex(/^0x[0-9a-f]{64}$/),
      token: EvmAddressSchema,
      tokenAsset: EvmAddressSchema,
      name: z.string(),
      ...TrackedExposureFields,
    }).strict().optional(),
    // The same token's vaults on other chains, each with its own shares and assets.
    additionalVaults: z.array(z.object({
      chain: z.string().trim().min(1),
      ...EvmAddressFields,
      assetAddress: EvmAddressSchema,
      ...OptionalEvmRpcFields,
    }).strict()).min(1).max(4).optional(),
    redemptionRoute: z.enum(["async-request", "infinifi-unstake"]).optional(),
    redemptionLock: z.array(z.object({
      selector: z.union([EvmSelectorSchema, z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\(\)$/)]),
      kind: z.enum(["cooldown-seconds", "unstake-window-seconds", "paused-bool"]),
      // `asset` reads the lock from the reviewed `slice.expectedAssetAddress`
      // when the vault's redemption delay is enforced by its underlying (for
      // example fxSAVE, whose claims settle through the fxSP cooldown).
      target: z.enum(["vault", "asset"]).optional(),
    }).strict()).max(8).optional(),
    redemptionLiquidity: z
      .discriminatedUnion("source", [
        morphoVaultV1RedemptionLiquiditySchema,
        morphoVaultV2RedemptionLiquiditySchema,
        atomicFullBackingRedemptionLiquiditySchema,
        yearnV3WithdrawableRedemptionLiquiditySchema,
        sboldSpWithdrawableRedemptionLiquiditySchema,
        stusdsUnusedFundsRedemptionLiquiditySchema,
        fraxtalHopWithdrawableRedemptionLiquiditySchema,
      ])
      .optional(),
    ...OptionalEvmRpcFields,
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.pooledClaim && (params.deployedExposure || params.slice.coinId || params.slice.depType)) {
      ctx.addIssue({
        code: "custom",
        path: ["pooledClaim"],
        message: "Opaque pooled claims cannot carry token dependencies or a deployed-exposure allocation",
      });
    }
    if ((params.deployedHolding || params.additionalVaults) && (params.pooledClaim || params.deployedExposure)) {
      ctx.addIssue({
        code: "custom",
        path: [params.deployedHolding ? "deployedHolding" : "additionalVaults"],
        message: "Measured holdings cannot be combined with a pooled claim or a reviewed deployed exposure",
      });
    }
    if (params.redemptionLock?.some((lock) => lock.target === "asset") && !params.slice.expectedAssetAddress) {
      ctx.addIssue({
        code: "custom",
        path: ["redemptionLock"],
        message: "Asset-targeted redemption locks require a reviewed slice.expectedAssetAddress",
      });
    }
    if (
      params.redemptionRoute === "infinifi-unstake" &&
      (params.redemptionLiquidity || params.redemptionLock?.length)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["redemptionRoute"],
        message: "InfiniFi unstake cannot configure vault-only redemptionLiquidity or redemptionLock",
      });
    }
    if (params.redemptionRoute === "infinifi-unstake" && (!params.slice.coinId || !params.slice.expectedAssetAddress)) {
      ctx.addIssue({
        code: "custom",
        path: ["slice"],
        message: "InfiniFi unstake requires reviewed slice.coinId and slice.expectedAssetAddress",
      });
    }
  });

const escrowBalanceIdentityCheckSchema = z
  .object({
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
    expectedAddress: EvmAddressSchema,
  })
  .strict();

const escrowBalanceSelectorReadSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
    // Capacity treats one whole escrowed token as one USD; every configured
    // member must therefore be a reviewed USD-pegged asset.
    decimals: z.number().int().nonnegative().max(36),
    identityCheck: escrowBalanceIdentityCheckSchema.optional(),
  })
  .strict();

const escrowBalanceErc20ReadSchema = z
  .object({
    contract: EvmAddressSchema,
    erc20BalanceOf: EvmAddressSchema,
    // Capacity treats one whole escrowed token as one USD; every configured
    // member must therefore be a reviewed USD-pegged asset.
    decimals: z.number().int().nonnegative().max(36),
    identityCheck: escrowBalanceIdentityCheckSchema.optional(),
  })
  .strict();

const escrowBalancePauseCheckSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
  })
  .strict();

const escrowBalanceRedemptionFeeSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    // Fraction of the redeemed amount on a 1e18 denominator (e.g. Frax BrandedCustodian redeemFee()).
    unit: z.literal("wad-fraction"),
  })
  .strict();

const escrowBalanceSharedParamsShape = {
  slice: reserveSliceDescriptorSchema.extend({ blacklistable: z.boolean().optional() }),
  ...RequiredSourceUrlsFields,
  holderEligibility: RedemptionHolderEligibilitySchema.optional(),
  settlementDelaySec: z.number().int().nonnegative().optional(),
  compareToCoinSupply: z.boolean().optional(),
  redemptionOutputAssetKey: z.string().trim().min(1).optional(),
  redemptionFee: escrowBalanceRedemptionFeeSchema.optional(),
  ...OptionalEvmRpcFields,
};

// One pinned escrow/reserve contract whose redemption capacity is readable as a
// single token-denominated view call. This original shape remains unchanged for
// existing configs. `args` are pre-encoded 32-byte ABI words and `decimals` is
// the escrowed asset's decimals, not the tracked coin's.
const escrowBalanceSingleParamsSchema = z
  .object({
    contract: EvmAddressSchema,
    selector: EvmSelectorSchema,
    args: z.array(EvmWordSchema).optional(),
    // Capacity treats one whole escrowed token as one USD, so the configured
    // asset must be a reviewed USD-pegged asset.
    decimals: z.number().int().nonnegative().max(36),
    // Optional boolean view on the same contract; a true word withholds the
    // route instead of publishing capacity as freely redeemable.
    pausedSelector: EvmSelectorSchema.optional(),
    ...escrowBalanceSharedParamsShape,
  })
  .strict();

// Bounded aggregation for routes whose direct capacity is split across several
// reviewer-pinned views. Every item is either a selector call whose first ABI
// return word is the capacity or an ERC-20 balanceOf(holder) call. Optional
// address-returning identity checks bind a read contract to a reviewed
// dependency. The adapter withholds the whole observation if any read or
// identity check fails.
const escrowBalanceMultiParamsSchema = z
  .object({
    reads: z
      .array(z.union([escrowBalanceSelectorReadSchema, escrowBalanceErc20ReadSchema]))
      .min(1)
      .max(16),
    pauseCheck: escrowBalancePauseCheckSchema.optional(),
    ...escrowBalanceSharedParamsShape,
  })
  .strict();

const escrowBalanceParamsSchema = z.union([
  escrowBalanceSingleParamsSchema,
  escrowBalanceMultiParamsSchema,
]);

// Same wrapper + M token contract addresses as the primary chain, deployed on
// another EVM network (M0's native-multichain model reuses addresses across
// chains). Used to aggregate total supply / underlying M balance across all
// deployments instead of reading only the primary chain.
const m0WrapperAdditionalDeploymentSchema = z
  .object({
    chain: z.string(),
    rpcUrl: AbsoluteUrlSchema.optional(),
  })
  .strict();

const m0WrapperUnderlyingParamsSchema = z
  .object({
    mode: z.enum(["wrapped-m-token", "m-extension"]),
    wrapperAddress: EvmAddressSchema.optional(),
    mTokenSelector: EvmSelectorSchema.optional(),
    expectedMTokenAddress: EvmAddressSchema.optional(),
    swapFacilitySelector: EvmSelectorSchema.optional(),
    expectedSwapFacilityAddress: EvmAddressSchema.optional(),
    swapperAddress: EvmAddressSchema.optional(),
    pausedSelector: EvmSelectorSchema.optional(),
    canSwapViaPathSelector: EvmSelectorSchema.optional(),
    slice: reserveSliceDescriptorSchema,
    ...OptionalSourceUrlsFields,
    ...OptionalEvmRpcFields,
    additionalDeployments: z.array(m0WrapperAdditionalDeploymentSchema).min(1).optional(),
    /** Open M0 token any holder can swap into. Every deployment's facility is checked. */
    holderExit: z.object({ tokenAddress: EvmAddressSchema, outputCoinId: z.string() }).strict().optional(),
    /** Stablecoin the extension accepts besides M, on the primary chain. */
    stableBacking: z.object({ tokenAddress: EvmAddressSchema, name: z.string(), ...TrackedExposureFields }).strict().optional(),
  })
  .strict();

const astherusEarnWrapperParamsSchema = z
  .object({
    earnAddress: EvmAddressSchema,
    expectedUnderlyingAddress: EvmAddressSchema,
    expectedShareAddress: EvmAddressSchema,
    underlyingDecimals: z.number().int().nonnegative().max(36),
    shareDecimals: z.number().int().nonnegative().max(36),
    slice: reserveSliceDescriptorSchema,
    ...OptionalEvmRpcFields,
  })
  .strict();

// MegaUSD custody is read on-chain at one pinned block: the issuer JSON is
// geo-gated from Workers and its amounts are never published, only used to
// flag roster drift. Params therefore pin the reviewed custodian roster itself.
const megausdCustodyRosterEntrySchema = z
  .object({
    chain: z.string().trim().min(1),
    token: EvmAddressSchema,
    custodian: EvmAddressSchema,
    assetKey: z.enum(["usdc", "usdtb"]),
  })
  .strict();

const megausdCustodyOnchainParamsSchema = z
  .object({
    rosterReviewedAt: StrictIsoDateOrUtcInstantSchema,
    roster: z.array(megausdCustodyRosterEntrySchema).min(1),
  })
  .strict()
  .superRefine((params, ctx) => {
    const [first] = params.roster;
    if (first === undefined) return;
    const seen = new Set<string>();
    const tokenByAsset = new Map<string, string>();
    for (const [index, entry] of params.roster.entries()) {
      if (entry.chain.toLowerCase() !== first.chain.toLowerCase()) {
        ctx.addIssue({
          code: "custom",
          path: ["roster", index, "chain"],
          message: "one pinned block cannot read a roster that spans chains",
        });
      }
      const duplicate = `${entry.assetKey}:${entry.custodian.toLowerCase()}`;
      if (seen.has(duplicate)) {
        ctx.addIssue({
          code: "custom",
          path: ["roster", index, "custodian"],
          message: `duplicate ${entry.assetKey} custodian ${entry.custodian}`,
        });
      }
      seen.add(duplicate);
      const token = tokenByAsset.get(entry.assetKey);
      if (token !== undefined && token.toLowerCase() !== entry.token.toLowerCase()) {
        ctx.addIssue({
          code: "custom",
          path: ["roster", index, "token"],
          message: `${entry.assetKey} uses more than one token contract`,
        });
      }
      tokenByAsset.set(entry.assetKey, entry.token);
    }
    for (const assetKey of ["usdc", "usdtb"] as const) {
      if (!tokenByAsset.has(assetKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["roster"],
          message: `the reviewed roster does not cover ${assetKey}`,
        });
      }
    }
  });

export const ERC4626_AND_ESCROW_PARAMS = {
  "forest-road-reserve-manager": requiredParams(forestRoadReserveManagerParamsSchema),
  "astherus-earn-wrapper": requiredParams(astherusEarnWrapperParamsSchema),
  "usdai-hub": requiredParams(usdaiHubParamsSchema),
  "erc4626-single-asset": requiredParams(erc4626SingleAssetParamsSchema),
  "escrow-balance": requiredParams(escrowBalanceParamsSchema),
  "m0-wrapper-underlying": requiredParams(m0WrapperUnderlyingParamsSchema),
  "m0-solana-wrapper": requiredParams(m0SolanaWrapperParamsSchema),
  "megausd-custody-onchain": requiredParams(megausdCustodyOnchainParamsSchema),
  "saturn-pyusdx": requiredParams(saturnPyusdxParamsSchema),
  "usdai-proof-of-reserves": optionalParams(usdaiProofOfReservesParamsSchema),
} as const;
