import type { RedemptionBackstopConfig } from "./shared";
import { defineBatch, defineConfigFamily, defineRecordEntries, finalizeBackstopRegistry } from "./factory";
import {
  collateralRedeemBase,
  documentedBoundSupplyFull,
  documentedVariableFee,
  fixedFee,
  LIQUITY_STYLE_REDEMPTION_FEE,
  MENTO_FPMM_MAX_FEE_BPS,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "./shared";
import {
  REVIEWED_DIRECT_REDEMPTION_AT,
  REVIEWED_EXIT_CREDIT_AT,
  REVIEWED_FOLLOWUP_REMEDIATION_AT,
  REVIEWED_MAY_BATCH_AT,
  REVIEWED_REMEDIATION_AT,
  REVIEWED_STABLECOIN_AUDIT_AT,
} from "./review-dates";
const REVIEWED_HIVE_HBD_AT = REVIEWED_MAY_BATCH_AT;
// Mento redemption batch: 13 coins' live reserve sync now reads direct
// on-chain redemption telemetry (Broker/BiPoolManager pools, the GBPm
// Liquity-v2-fork CDP, or the JPYm/CHFm FPMM pools), so their capacity model
// moves from documented-bound to reserve-sync-metadata.
const REVIEWED_MENTO_LIVE_REDEMPTION_AT = "2026-07-09";
const REVIEWED_REDEMPTION_OUTPUTS_AT = "2026-07-15";
const REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT = "2026-07-19";
const MENTO_BIPOOLMANAGER_DOC = sourceRefRouteCapacityFees(
  "Mento BiPoolManager smart-contract docs",
  "https://docs.mento.org/mento/build-on-mento/smart-contracts/bipoolmanager",
);
const MENTO_V3_DOC = sourceRef("Mento V3 docs", "https://docs.mento.org/mento-v3", ["route"]);
const MENTO_V3_FPMM_DOC = sourceRef("Mento V3 FPMM mechanics", "https://docs.mento.org/mento-v3/dive-deeper/fpmm", [
  "route",
  "capacity",
  "fees",
  "settlement",
]);
const SOURCE_FILE_PATH = "shared/lib/redemption-backstop-configs/collateral-redeem.ts";
function defineCollateralRecordEntries(configs: Record<string, RedemptionBackstopConfig>) {
  return defineRecordEntries(configs, {
    sourceFilePath: SOURCE_FILE_PATH,
  });
}

function defineLiveCollateralConfig(overrides: Partial<RedemptionBackstopConfig>): RedemptionBackstopConfig {
  return { ...collateralRedeemBase, capacityModel: { kind: "reserve-sync-metadata" }, ...overrides };
}

function defineCollateralConfig(overrides: Partial<RedemptionBackstopConfig>): RedemptionBackstopConfig { return { ...collateralRedeemBase, ...overrides }; }

function defineReviewedCollateralConfig(reviewedAt: string, overrides: Partial<RedemptionBackstopConfig>): RedemptionBackstopConfig {
  return { ...collateralRedeemBase, ...documentedBoundSupplyFull(reviewedAt), ...overrides };
}

const xgldRedemptionConfig = defineCollateralConfig({
  reviewedAt: "2026-10-09",
  capacityModel: { kind: "unquantified" },
  accessModel: "permissionless-onchain",
  holderEligibility: "any-holder",
  settlementModel: "queued",
  executionModel: "rules-based-nav",
  outputAssetType: "stable-single",
  outputAssets: ["xaut-tether"],
  costModel: fixedFee(0, "XGLDRedeemer deducts no fee on chain; Unitas docs state 0.1%, which the verified contract does not charge. Gas and any bridge costs are separate"),
  docs: [
    sourceRef("Unitas XGLD native redemption", "https://docs.unitas.so/overview/xgld.md", ["route", "capacity", "access", "fees", "settlement"]),
    sourceRef("Verified XGLDRedeemer source on BNB Chain", "https://sourcify.dev/server/v2/contract/56/0x2Ac5abD45FeA3D72AFC1c68500Ba4a677153003C?fields=sources,abi", ["route", "access", "fees"]),
    sourceRef("Unitas XGLD Base-to-BNB redemption prerequisite", "https://docs.unitas.so/guides/how-to-bridge-xgld.md", ["route", "access"]),
    sourceRef("Unitas XGLD primary and secondary access guide", "https://docs.unitas.so/guides/how-to-buy-xgld.md", ["route", "access"]),
  ],
});
const mentoFpmmImplementation = sourceRef(
  "Mento V3 FPMM verified implementation",
  "https://celo.blockscout.com/address/0x8cB0518a0510Ab62450F79f3cD9EE0cbdDB77F30?tab=contract",
  ["fees"],
);
// https://forno.celo.org at 2026-12-12T11:28:53Z. Observed at 11:29:10Z
// (eth_getStorageAt implementation slots), then 11:29:48Z (eth_getCode
// matching Blockscout, token0/token1 and lpFee/protocolFee calls).
const mentoFxFpmmFees = {
  costModel: documentedVariableFee(
    "Mento V3 FPMM charges lpFee plus protocolFee on the swap into USDm. Live quotes use the observed fee. During scheduled closures the combined fee can reach 200 bps before reopening.",
    "formula",
  ),
  v9RouteCostTerms: {
    feeBpsMax: MENTO_FPMM_MAX_FEE_BPS,
    publishedFeeSchedule: {
      reviewedAt: "2026-12-12",
      reviewer: "Pharos Safety Score curation",
      docs: [mentoFpmmImplementation],
      rationale: "At Celo block 85174175 (0xd1934c0c35c4a9e5c3920bccd50f52fc648f0dbbf388c083c2e5814273055571), the EURm, CHFm and JPYm pools paired with USDm all resolved via EIP-1967 to this implementation. Both fee setters enforce a combined maximum of 200 bps. getAmountOut deducts their sum on a 10,000 denominator in both directions. The delayed route uses that ceiling independently of USDm valuation, pool inventory, breakers and settlement timing.",
    },
  },
} satisfies Pick<RedemptionBackstopConfig, "costModel" | "v9RouteCostTerms">;

const mentoFpmmPoolRedeemConfig: RedemptionBackstopConfig = defineLiveCollateralConfig({
  reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT,
  outputAssetType: "stable-single",
  outputAssets: ["cusd-celo"],
  ...mentoFxFpmmFees,
  docs: [
    sourceRefRouteCapacityAccess("Mento V3 reserve docs", "https://docs.mento.org/mento-v3/dive-deeper/the-reserve"),
    sourceRef("Getting Mento stables on Celo", "https://docs.mento.org/mento-v3/other/getting-mento-stables/on-celo", [
      "route",
      "fees",
      "settlement",
      "access",
    ]),
    sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity", "fees", "settlement"]),
    mentoFpmmImplementation,
    MENTO_V3_FPMM_DOC,
    MENTO_V3_DOC,
  ],
});

// The remaining Broker/BiPoolManager FX routes use a pool spread.
const mentoBrokerPoolRedeemConfig: RedemptionBackstopConfig = defineLiveCollateralConfig({
  reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT,
  outputAssetType: "stable-single",
  outputAssets: ["cusd-celo"],
  costModel: documentedVariableFee(
    "Mento sets a separate spread for each pool. The cost of swapping into USDm depends on that pool's current spread.",
    "formula",
  ),
  docs: [
    sourceRef(
      "Mento Broker contract (pinned)",
      "https://github.com/mento-protocol/mento-core/blob/07ecf3df5650a33ea6957f1ad2966e02c5082253/contracts/swap/Broker.sol",
      ["route", "access", "settlement"],
    ),
    sourceRef("MGP-18: Mento V2 deprecation", "https://forum.celo.org/t/mgp-18-mento-v2-deprecation/13740", ["route", "access"]),
    sourceRef("Mento V3 addresses", "https://docs.mento.org/mento-v3/build/deployments/addresses", ["route", "access"]),
    sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity"]),
    MENTO_BIPOOLMANAGER_DOC,
    MENTO_V3_DOC,
  ],
});

const MENTO_ROUTE_CONFIGS = defineConfigFamily(
  [
    {
      id: "cusd-celo",
      outputAssets: ["usdc-circle", "usdt-tether"],
      reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_AT,
      outputAssetType: "stable-basket" as const,
      costModel: documentedVariableFee(
        "Mento adds the liquidity provider fee and the protocol fee. Pharos shows the higher combined fee across the USDC and USDT pools.",
        "formula",
      ),
      docs: [
        sourceRefRouteCapacity("Mento V3 reserve docs", "https://docs.mento.org/mento-v3/dive-deeper/the-reserve"),
        sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity"]),
        MENTO_BIPOOLMANAGER_DOC,
        MENTO_V3_FPMM_DOC,
        MENTO_V3_DOC,
      ],
    },
    {
      id: "ceur-celo",
      outputAssets: ["cusd-celo", "eurc-circle"],
      reviewedAt: "2026-12-24",
      outputAssetType: "stable-basket" as const,
      ...mentoFxFpmmFees,
      docs: [
        sourceRefRouteCapacity("Mento V3 reserve docs", "https://docs.mento.org/mento-v3/dive-deeper/the-reserve"),
        sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity"]),
        mentoFpmmImplementation,
        MENTO_V3_FPMM_DOC,
        MENTO_V3_DOC,
      ],
    },
    {
      id: "gbpm-mento",
      outputAssets: ["cusd-celo"],
      reviewedAt: REVIEWED_MENTO_LIVE_REDEMPTION_AT,
      outputAssetType: "stable-single" as const,
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
      docs: [
        sourceRef("Mento CDP docs", "https://docs.mento.org/mento-v3/dive-deeper/cdp", [
          "route",
          "capacity",
          "access",
          "settlement",
          "fees",
        ]),
        sourceRef("Mento CDP smart-contract docs", "https://docs.mento.org/mento-v3/build/smart-contracts/cdps", [
          "route",
          "capacity",
          "access",
          "settlement",
          "fees",
        ]),
        sourceRef("Mento V3 addresses", "https://docs.mento.org/mento-v3/build/deployments/addresses", [
          "route",
          "access",
        ]),
        sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity"]),
        MENTO_V3_DOC,
      ],
    },
  ],
  ({ id: _id, ...row }) => defineLiveCollateralConfig(row),
);

const COLLATERAL_REDEEM_REGISTRY_ENTRIES = [
  ...defineCollateralRecordEntries({ "xgld-unitas": xgldRedemptionConfig }),
  ...defineBatch(
    ["jpym-mento"],
    { ...mentoFpmmPoolRedeemConfig, outputAssets: ["cusd-celo"] },
    {
      sourceFilePath: SOURCE_FILE_PATH,
    },
  ),
  ...defineBatch(
    ["chfm-mento"],
    {
      ...mentoFpmmPoolRedeemConfig,
    },
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
  ...defineBatch(
    ["audm-mento", "brlm-mento", "cadm-mento", "copm-mento", "ghsm-mento", "kesm-mento", "zarm-mento"],
    mentoBrokerPoolRedeemConfig,
    { sourceFilePath: SOURCE_FILE_PATH },
  ),
  ...defineCollateralRecordEntries({
    "usdso-somnia": defineCollateralConfig({
      outputAssetType: "stable-single",
      outputAssets: ["frxusd-frax"],
      capacityModel: { kind: "reserve-sync-metadata" },
      v9RouteReviewTerms: {
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity"],
        rationale: "Reviewed local frxUSD backing alone does not establish executable output. Current capacity requires fresh exact-custodian redemption telemetry; historical custody and child supply are not static capacity bounds.",
        reviewedAt: "2026-10-15",
        docs: [sourceRefFull("USD Somnia holder redemption", "https://somnia.network/usdso-stablecoin")],
      },
      costModel: documentedVariableFee(
        "The Somnia custodian charged no redemption fee on 2026-12-01. The owner can set any fee below 100%. Gas and any fees to redeem frxUSD are extra.",
        "formula",
      ),
      reviewedAt: "2026-10-15",
      docs: [
        sourceRefFull("USD Somnia holder redemption", "https://somnia.network/usdso-stablecoin"),
        sourceRefFull("Verified BrandedCustodian implementation", "https://explorer.somnia.network/api/v2/smart-contracts/0xd2478f5db285e7d4f1a260c9f142168124d02370"),
        sourceRef("USDso issuer terms", "https://somnia.network/usdso-terms-of-service", ["access"]),
      ],
    }),
    "usdfc-secured-finance": defineCollateralConfig({
      outputAssets: ["asset:fil"],
      capacityModel: { kind: "unquantified" },
      v9RouteReviewTerms: {
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity"],
        rationale: "The FIL holder-redemption mechanism is verified, but gross ActivePool debt does not measure the current eligible Trove debt, collateral and oracle constraints for an executable request. The configured native-pool reader supplies fee and route diagnostics only; no full-supply or historical FIL capacity is inferred.",
        reviewedAt: "2026-10-03",
        docs: [sourceRefFull("USDFC redemption mechanics", "https://docs.secured.finance/usdfc-stablecoin/core-mechanics/redemption")],
      },
      costModel: documentedVariableFee("USDFC redemption charges 50 bps plus the dynamic Base Rate, applied after the request's own Base Rate increase and paid in FIL; unlike borrowing, redemption has no 5% fee cap.", "formula"),
      reviewedAt: "2026-10-03",
      docs: [
        sourceRefFull("USDFC redemption mechanics", "https://docs.secured.finance/usdfc-stablecoin/core-mechanics/redemption"),
        sourceRef("USDFC deployed TroveManager", "https://docs.secured.finance/usdfc-stablecoin/deployed-contracts", ["route", "capacity"]),
      ],
    }),
    "bold-liquity": defineLiveCollateralConfig({
      outputAssets: ["asset:weth", "asset:wsteth", "asset:reth"],
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
      reviewedAt: "2026-03-22",
      docs: [
        sourceRefRouteCapacityFees("Liquity V2 redemption docs", "https://docs.liquity.org/v2-faq/redemptions-and-delegation"),
        sourceRefRouteCapacityFees("Liquity v2 repository", "https://github.com/liquity/bold"),
      ],
    }),
    "lusd-liquity": defineLiveCollateralConfig({
      outputAssets: ["asset:eth"],
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
      reviewedAt: "2026-03-22",
      docs: [
        sourceRefRouteCapacityFees("Liquity redemption docs", "https://docs.liquity.org/liquity-v1/faq/lusd-redemptions"),
        sourceRef("Liquity v1 contract addresses", "https://docs.liquity.org/liquity-v1/documentation/resources", [
          "capacity",
        ]),
      ],
    }),
    "feusd-felix": defineLiveCollateralConfig({
      outputAssetType: "mixed-collateral",
      outputAssets: ["asset:whype", "asset:feubtc", "asset:khype", "asset:wsthype"],
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
      docs: [
        sourceRef(
          "Felix feUSD redemption fee and collateral payout",
          "https://usefelix.gitbook.io/docs/lending-products/quickstart/faq",
          ["route", "fees", "access", "settlement"],
        ),
        sourceRef(
          "Felix deployed collateral registry and redemption interface",
          "https://usefelix.gitbook.io/docs/developers/market-1-feusd-cdp",
          ["route", "fees", "access"],
        ),
      ],
    }),
    "meusd-mezo": defineLiveCollateralConfig({
      outputAssets: ["asset:btc"],
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      costModel: fixedFee(75, "75 bps of the BTC drawn, paid by the redeemer"),
      docs: [
        sourceRefRouteCapacityFees("Mezo MUSD overview", "https://mezo.org/docs/users/musd/"),
        sourceRef("Mezo MUSD redemption guide", "https://mezo.org/docs/developers/musd/musd-redemptions", [
          "route",
          "capacity",
          "fees",
          "access",
        ]),
      ],
    }),
    "nect-beraborrow": defineLiveCollateralConfig({
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      costModel: documentedVariableFee(
        "Decaying baseRate plus a floor set per branch: 50 bps on most branches, 200 bps on the WETH, uniBTC, beraETH and original Kodiak Island branches, and 30 to 100 bps on a few others. Sunsetting branches charge no fee.",
        "formula",
      ),
      docs: [
        sourceRefRouteCapacityFees(
          "Beraborrow NECT peg docs",
          "https://beraborrow.gitbook.io/docs/nect-stablecoin/redemptions/usdnect-peg",
        ),
      ],
    }),
    "fxusd-f-x-protocol": defineLiveCollateralConfig({
      outputAssets: ["asset:wsteth", "asset:wbtc"],
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      costModel: fixedFee(50, "Protocol docs list a 50 bps redemption fee"),
      docs: [
        sourceRefRouteCapacityFees("f(x) docs", "https://fxprotocol.gitbook.io/fx-docs"),
        sourceRef("f(x) app", "https://fx.aladdin.club", ["capacity"]),
      ],
    }),
    "usdaf-asymmetry": defineLiveCollateralConfig({
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      outputAssets: ["asset:wbtc", "asset:tbtc", "asset:susds", "asset:sfrxusd", "asset:scrvusd", "asset:ysybold"],
      outputAssetType: "mixed-collateral",
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
    }),
    "usdq-quill": defineLiveCollateralConfig({
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      outputAssets: ["asset:weth", "asset:wsteth", "asset:weeth"],
      outputAssetType: "mixed-collateral",
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
    }),
    "cdp-enosys": defineLiveCollateralConfig({
      outputAssets: ["asset:fxrp", "asset:wflr", "asset:stxrp", "asset:sflr"],
      reviewedAt: REVIEWED_FOLLOWUP_REMEDIATION_AT,
      outputAssetType: "mixed-collateral",
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
      docs: [
        sourceRefFull(
          "Flare Enosys Loans launch update",
          "https://flare.network/news/enosys-loans-xrp-backed-stablecoin-flare",
        ),
        sourceRef(
          "Enosys verified collateral registry and redemption loop",
          "https://flare-explorer.flare.network/api/v2/smart-contracts/0x9cbb9b5376f2ecf281ff66bba8fe2d70f48138f4",
          ["route", "fees", "access", "settlement"],
        ),
      ],
    }),
    "ussd-sonic-labs": defineLiveCollateralConfig({
      outputAssetType: "stable-single",
      outputAssets: ["frxusd-frax"],
      reviewedAt: REVIEWED_EXIT_CREDIT_AT,
      costModel: documentedVariableFee(
        "The Sonic custodian charged no redemption fee on 2026-12-01. The owner can set any fee below 100%. Gas and any fees to redeem frxUSD are extra.",
        "formula",
      ),
      docs: [
        sourceRef("Sonic USSD docs", "https://docs.soniclabs.com/sonic/ussd", [
          "route",
          "capacity",
          "access",
          "settlement",
        ]),
        sourceRef(
          "USSD BrandedCustodian verified contract",
          "https://sonicscan.org/address/0x54e14489646fd9693ea5071cb5dfeb1f5afa8f03#code",
          ["route", "capacity", "fees", "settlement"],
        ),
        sourceRef("Sonic USSD page", "https://www.soniclabs.com/ussd", ["route", "capacity", "settlement"]),
      ],
    }),
    "reusd-resupply": defineLiveCollateralConfig({
      reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT,
      outputAssetType: "mixed-collateral",
      outputAssets: ["asset:crvusd", "asset:frxusd"],
      costModel: {
        ...documentedVariableFee(
          "Communal redemption at a 1% base fee, plus up to a further 1% when a single redemption exceeds 20% of a pair's debt or a pair is redeemed disproportionately, plus any crvUSD/frxUSD premium above $1. Fees are set by governance.",
          "formula",
        ),
        feeBpsMin: 99,
      },
      docs: [
        sourceRefRouteCapacityFees("Resupply stability mechanics", "https://docs.resupply.fi/resupply-protocol/stability-mechanics"),
        sourceRefRouteCapacity(
          "Resupply collateralized debt positions",
          "https://docs.resupply.finance/resupply-protocol/collateralized-debt-positions",
        ),
        sourceRef("Resupply app", "https://resupply.fi/redeem", ["route", "capacity", "settlement"]),
      ],
    }),
    ...MENTO_ROUTE_CONFIGS,
    "usdp-parallel": defineLiveCollateralConfig({
      // Live-only since v4.35: the escrow-balance adapter sums the
      // Parallelizer's per-collateral getIssuedByCollateral reads (verified
      // proportional basket redemption, so the sum is the honest bound); when
      // the read is unavailable the route is left unrated instead of assuming
      // full-supply immediacy.
      capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
      reviewedAt: "2026-08-12",
      outputAssetType: "mixed-collateral",
      outputAssets: [
        "asset:frxusd",
        "asset:sfrxusd",
        "asset:usde",
        "asset:susde",
        "asset:usds",
        "asset:susds",
        "asset:usdc",
        "asset:ygamiusdc",
      ],
      costModel: documentedVariableFee(
        "On 2026-12-01, all four Parallelizer vaults paid 0.995 of face value in collateral at or above 100% collateralization, a 50 bps discount. Below 100%, the payout also depends on the collateral ratio and a variable penalty. Governance can change these terms. Pharos shows the largest discount quoted for 1,000 USDp across active vaults.",
        "formula",
      ),
      docs: [
        sourceRefRouteCapacityFees(
          "Parallelizer Module",
          "https://docs.parallel.best/products/parallel-v3/how-it-works/parallelizer-module",
        ),
        sourceRefRouteCapacity(
          "Parallelizer Module integration",
          "https://docs.parallel.best/developers-hub/parallel-v3/build-on-parallel/parallelizer-module-integration",
        ),
        sourceRefRouteCapacity(
          "Parallel USDp implementation",
          "https://docs.parallel.best/products/parallel-v3/stablecoins-and-savings/usdp-and-susdp/implementation",
        ),
        sourceRefRouteCapacityFees(
          "Parallel proportional redemption fee and penalty (observed October 9, 2026)",
          "https://docs.parallel.best/products/parallel-v3/fees",
        ),
        sourceRefRouteCapacityFees(
          "Parallelizer Redeemer facet (_quoteRedemptionCurve)",
          "https://github.com/parallel-protocol/parallel-parallelizer/blob/main/contracts/parallelizer/facets/Redeemer.sol",
        ),
      ],
    }),
    "hyusd-hylo": defineReviewedCollateralConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
      capacityModel: { kind: "unquantified" },
      routeStatus: "suspended",
      routeSuspension: {
        routeId: "redemption:hyusd-hylo:collateral-redeem",
        channel: "Hylo exchange collateral redemption",
        suspendedAt: "2026-12-11",
        reviewedAt: "2026-12-22",
        reviewer: "Pharos Hylo incident review",
        reason: "Hylo activated its emergency pause on December 11, 2026 after the hyloSOL pricing exploit. The protocol pause was lifted on December 15 and the collateral pools were open by December 21. When checked on December 22 (finalized Solana slot 484777889), no pool could quote a hyUSD redemption: all five volatile pools were above the 150% collateral ratio at which redemption stops, and the USDC pool was empty. Secondary trading is separate.",
        sources: [{
          url: "https://x.com/hylo_so/status/2131576253475946896",
          quote: "At 22:29 UTC, Hylo’s emergency pause mechanism was activated.",
        }, {
          url: "https://x.com/hylo_so/status/2133279388745572723",
          quote: "Minting and redemptions have resumed for both markets",
        }],
      },
      outputAssetType: "mixed-collateral",
      reviewedAt: "2026-10-09",
      costModel: documentedVariableFee(
        "Hylo publishes separate configurable USDC mint and redeem fees (0% and 0.2% in the reviewed documentation) and collateral-ratio-dependent piecewise redemption curves for volatile pools. These are documented mechanics, not a fixed current fee or a verified complete deployed route set",
        "formula",
      ),
      docs: [
        sourceRefRouteCapacity("Hylo multi-asset architecture", "https://docs.hylo.so/protocol-overview/multi-asset-architecture.md"),
        sourceRef(
          "Hylo dynamic collateral routing",
          "https://docs.hylo.so/protocol-overview/dynamic-collateral-routing.md",
          ["route", "fees", "settlement"],
        ),
        sourceRef(
          "Hylo official mainnet mint and program directory",
          "https://docs.hylo.so/security/onchain-addresses.md",
          ["route"],
        ),
      ],
    }),
    "satusd-river": defineLiveCollateralConfig({
      reviewedAt: "2026-11-24",
      outputAssetType: "mixed-collateral",
      outputAssets: [
        "asset:weth",
        "asset:eth",
        "asset:wbtc",
        "asset:weeth",
        "asset:unibtc",
        "asset:lbtc",
        "asset:enzobtc",
        "asset:clbtc",
        "asset:cbbtc",
        "asset:btcb",
        "asset:wbnb",
        "asset:solvbtc",
        "asset:bfbtc",
        "asset:tbtc",
        "asset:xsolvbtc",
        "asset:fbtc",
        "asset:stbtc",
        "asset:ubtc",
        "asset:hemibtc",
        "asset:ibtc",
        "asset:wstbtc",
        "asset:xbtc",
      ],
      costModel: documentedVariableFee(
        "Redemption fee = redemptionFeeFloor (50 bps) + baseRate, where baseRate rises with redeemed supply and decays over time",
        "formula",
      ),
      docs: [
        sourceRefRouteCapacityFees("River satUSD redemption docs", "https://docs.riverai.inc/products/editor/redemption.md"),
        sourceRefRouteCapacity("River FAQ", "https://docs.riverai.inc/intro/faq.md"),
        sourceRef("River deployed contracts (per-chain TroveManager collateral directory)", "https://docs.riverai.inc/outro/deployed-contracts.md", ["route"]),
        sourceRef(
          "Satoshi Protocol TroveManager source (pinned)",
          "https://github.com/Satoshi-Protocol/satoshi-core/blob/7f5eddaed965904fde10ea1d40c4c4b3ea118ada/src/core/TroveManager.sol",
          ["fees"],
        ),
      ],
    }),
    "doc-money-on-chain": defineCollateralConfig({
      outputAssets: ["asset:btc"],
      capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.95, confidence: "documented-bound" },
      reviewedAt: REVIEWED_EXIT_CREDIT_AT,
      costModel: documentedVariableFee(
        "Direct redemption carries no vendor markup or interest. The commission depends on the BTC value and whether the holder pays in RBTC or has enough MoC and has approved its use. Governance can change either rate without a cap. Pharos shows the higher rate.",
        "formula",
      ),
      docs: [
        sourceRef(
          "Money On Chain account/vendor-dependent fee calculation",
          "https://docs.moneyonchain.com/main-rbtc-contract/integration-with-moc-platform/fees-calculation.md",
          ["fees"],
        ),
        sourceRef("DOC overview", "https://moneyonchain.com/doc-stablecoin/", ["route"]),
        sourceRefRouteCapacity(
          "Money On Chain main concepts",
          "https://docs.moneyonchain.com/main-rbtc-contract/money-on-chain-platform/main-concepts",
        ),
        sourceRef(
          "Redeeming DOCs",
          "https://docs.moneyonchain.com/main-rbtc-contract/integration-with-moc-platform/getting-docs/redeeming-docs",
          ["route", "fees"],
        ),
        sourceRef(
          "Verified MoCInrate implementation (commissionRatesByTxType, calculateVendorMarkup)",
          "https://rootstock.blockscout.com/address/0xce231cc7b1cb83d2b46330940cf7d219a13e1a85?tab=contract",
          ["fees"],
        ),
        sourceRef(
          "Verified MoCExchange implementation (redeemFreeDoc)",
          "https://rootstock.blockscout.com/address/0x9bfbbdb1bf118e15249bb70460a1f4886511b53c?tab=contract",
          ["fees", "route"],
        ),
      ],
    }),
    "usbd-bima": defineReviewedCollateralConfig("2026-10-09", {
      capacityModel: { kind: "unquantified" },
      routeStatus: "suspended",
      routeSuspension: {
        routeId: "redemption:usbd-bima:collateral-redeem",
        channel: "Bima TroveManager collateral redemption",
        suspendedAt: "2026-12-22",
        reviewedAt: "2026-12-25",
        reviewer: "Pharos Bima redemption review",
        reason: "Collateral redemption cannot execute on any chain with vault debt (re-verified 2026-12-25 at Ethereum block 26709454 and Hemi blocks 6030014/6030032). All three Ethereum TroveManagers hold zero collateral. On Hemi, BorrowerOperations.getTCR() required by redeemCollateral reverts with PriceFeed__FeedFrozenError, and the Hemi esBTC branch (100.004210 esBTC vs 5,527,850.35 USBD debt) sets redemptionFeeFloor = maxRedemptionFee = 100%. This is an on-chain observation as of the date shown, not an issuer announcement or an inferred onset. Peg Stability Modules are separate.",
        sources: [{
          url: "https://etherscan.io/address/0x8Ed4f24F71fFbfBA5109be1eD13c83b7cC657938#code",
          quote: "Cannot redeem when TCR < MCR",
        }],
      },
      outputAssets: ["asset:btc"],
      outputAssetType: "mixed-collateral",
      costModel: documentedVariableFee(
        "The redemption fee is a minimum rate plus a base rate, up to a maximum. The base rate rises with the share of debt redeemed and falls over time. Branches being wound down charge no fee. Rates differ by branch and can change.",
        "formula",
      ),
      v9RouteCostTerms: {
        feeBpsMax: 10_000,
        publishedFeeSchedule: {
          reviewedAt: "2026-10-10",
          reviewer: "Sol curation campaign 2026-10-11 (K4ExitTermsModel)",
          docs: [sourceRef("Bima setParameters and _calcRedemptionRate enforce a 100% maximum", "https://raw.githubusercontent.com/Bima-Labs/bima-v1-core/mainnet-v2/contracts/core/TroveManager.sol", ["fees"])],
          rationale: "The implementation requires maxRedemptionFee <= BIMA_DECIMAL_PRECISION and caps floor plus updated baseRate at maxRedemptionFee. The conservative universal protocol-deduction ceiling is 100%, not a sampled branch rate. This consumes the entire output and cannot certify positive executable capacity or zero gas cost.",
        },
      },
      docs: [
        sourceRefRouteCapacityFees(
          "Bima mainnet TroveManager redemption and fee implementation",
          "https://raw.githubusercontent.com/Bima-Labs/bima-v1-core/mainnet-v2/contracts/core/TroveManager.sol",
        ),
        sourceRef(
          "Bima mainnet deployment and collateral registry",
          "https://raw.githubusercontent.com/Bima-Labs/bima-v1-core/mainnet-v2/docs/mainnet.md",
          ["route"],
        ),
        sourceRef("BIMA risk management + liquidations", "https://docs.bima.money/risk-management-+-liquidations", [
          "capacity",
        ]),
      ],
    }),
    "deuro-deuro": defineLiveCollateralConfig({
      reviewedAt: "2026-08-12",
      outputAssetType: "stable-basket",
      unresolvedOutputAssetKeys: [
        "asset:eurt",
        "eurs-stasis",
        "asset:veur",
        "eurc-circle",
        "eurr-stablr",
        "europ-schuman",
        "euri-banking-circle",
        "asset:eure-legacy-ethereum",
        "asset:eura",
      ],
      unresolvedOutputDisposition: "reviewed-external",
      costModel: fixedFee(
        0,
        "Verified StablecoinBridge source burns dEURO and transfers the decimal-converted underlying amount 1:1 with no fee deduction",
      ),
      docs: [
        sourceRefRouteCapacityAccess("dEURO contract registry", "https://docs.deuro.com/smart-contracts"),
        sourceRef("dEURO stablecoin bridges", "https://docs.deuro.com/swap", [
          "route",
          "capacity",
          "fees",
          "settlement",
        ]),
        sourceRefFull(
          "dEURO StablecoinBridge source",
          "https://github.com/d-EURO/smartContracts/blob/develop/contracts/StablecoinBridge.sol",
        ),
        sourceRef(
          "Verified EURC StablecoinBridge deployment",
          "https://eth.blockscout.com/address/0xdcc4835b34b4c05eb28b8defac4d03d00842c2df?tab=contract",
          ["route", "capacity", "fees", "settlement"],
        ),
      ],
    }),
    "cjpy-yamato": defineLiveCollateralConfig({
      outputAssets: ["asset:eth"],
      reviewedAt: "2026-08-12",
      // Live-only since v4.34: the Yamato adapter reads the priority
      // registry's redeemable cap each run (converted JPY -> ETH -> USD
      // through the protocol oracle and the shared ETH/USD reference); when
      // the read is unavailable the route is left unrated instead of
      // assuming full-supply immediacy.
      outputAssetType: "bluechip-collateral",
      costModel: fixedFee(
        0,
        "Yamato charges no net protocol fee on ordinary redemptions, as reviewed on 2026-10-03. The redeemer receives both the ETH payout and the gas compensation. Network gas and rounding still apply.",
      ),
      docs: [
        sourceRef("Yamato Protocol", "https://yamato.jp/", ["route"]),
        sourceRefRouteCapacityFees("Yamato docs", "https://yamato-protocol.gitbook.io/docs/"),
        sourceRef(
          "YamatoRedeemerV5 verified source (reviewed 2026-10-03)",
          "https://eth.blockscout.com/address/0xd869dd57566daf8f160090fc0f3ff362f953a019?tab=contract",
          ["fees"],
        ),
      ],
    }),
    "uusd-youves": defineReviewedCollateralConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
      capacityModel: { kind: "unquantified" },
      outputAssets: ["asset:xtz", "asset:tzbtc", "asset:sirs", "asset:usdt"],
      settlementModel: "days",
      executionModel: "rules-based-nav",
      outputAssetType: "mixed-collateral",
      costModel: fixedFee(
        625,
        "Holder conversion price is 0.9375 of target value, implying a 6.25% haircut before collateral market-price conversion",
      ),
      v9RouteReviewTerms: {
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity", "settlement", "cost"],
        rationale: "Only eligible targetable minter vaults can fund holder conversion; neither the holder's balance nor aggregate collateral proves an executable capacity or full-supply entitlement. The 24-hour announcement window is not a completed-conversion maximum. The 0.9375 conversion price records a 625-bps haircut, not a complete request-sized cost bound including collateral valuation and network charges.",
        reviewedAt: "2026-10-14",
        docs: [
          sourceRef("Youves holder conversion constraints (reviewed 2026-10-14; undated primary page)", "https://docs.youves.com/syntheticAssets/stableTokens/incentiveFeatures/userConversionRights/Holder-Conversion-Right/", ["route", "capacity", "access", "settlement"]),
          sourceRef("Youves conversion price terms (reviewed 2026-10-14; undated primary page)", "https://docs.youves.com/syntheticAssets/stableTokens/incentiveFeatures/userConversionRights/User-Conversion-Terms/", ["route", "fees", "settlement"]),
        ],
      },
      docs: [
        sourceRef(
          "Youves holder conversion right",
          "https://docs.youves.com/syntheticAssets/stableTokens/incentiveFeatures/userConversionRights/Holder-Conversion-Right/",
          ["route", "capacity", "access", "settlement"],
        ),
        sourceRef(
          "Youves conversion terms",
          "https://docs.youves.com/syntheticAssets/stableTokens/incentiveFeatures/userConversionRights/User-Conversion-Terms/",
          ["route", "fees", "settlement"],
        ),
        sourceRef(
          "Youves collateral management",
          "https://docs.youves.com/syntheticAssets/stableTokens/collateralManagement/Collateral-Management-Details",
          ["capacity"],
        ),
      ],
    }),
    "hbd-hive": defineReviewedCollateralConfig(REVIEWED_HIVE_HBD_AT, {
      outputAssets: ["asset:hive"],
      settlementModel: "days",
      executionModel: "rules-based-nav",
      outputAssetType: "mixed-collateral",
      costModel: documentedVariableFee(
        "Hive HBD conversion has no extra conversion fee, but its debt-ratio haircut and 3.5-day median-price window leave all-in USD redemption cost unquantified without current payout valuation",
        "formula",
      ),
      v9RouteReviewTerms: {
        settlementModel: "days",
        settlementDelaySec: 302_400,
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["cost"],
        rationale: "Reviewed 2026-10-20 against the node-reported Hive 1.28.8 revision 274384a8adddf54b69965a7fd43d8eb0ddda7701: native convert schedules the request for 302400 seconds and process_conversions automatically issues and credits HIVE to the owner for every due regular request. The completed endpoint is asset:hive, not fiat USD. Request 1041114513 for 1000 HBD in block 110848396 (2026-10-17T08:59:03Z) filled in block 110948374 (2026-10-20T20:59:00Z) for 20408.163 HIVE; both native block identities were corroborated on two nodes. This ordinary protocol completion bound assumes a progressing chain and established price feed; it grants neither same-notional executable capacity nor a USD realization guarantee. Debt-ratio haircut and current HIVE payout valuation remain unquantified cost/output facts.",
        reviewedAt: "2026-10-20",
        docs: [
          sourceRef("Hive HBD completed conversion terms (reviewed 2026-10-20)", "https://hive.io/hbd/", ["route", "fees", "settlement"]),
          sourceRef("Hive convert operation output-deposit specification", "https://developers.hive.io/apidefinitions/broadcast-ops.html#broadcast_ops_convert", ["route", "settlement"]),
          sourceRef("Hive 1.28.8 native conversion scheduling and admission", "https://github.com/openhive-network/hive/blob/274384a8adddf54b69965a7fd43d8eb0ddda7701/libraries/chain/hive_evaluator_transfer.cpp#L474-L490", ["route", "settlement"]),
          sourceRef("Hive 1.28.8 automatic HIVE credit for every due regular conversion", "https://github.com/openhive-network/hive/blob/274384a8adddf54b69965a7fd43d8eb0ddda7701/libraries/chain/database_conversion.cpp#L29-L175", ["route", "settlement"]),
          sourceRef("Hive 1.28.8 mainnet conversion-delay constants", "https://github.com/openhive-network/hive/blob/274384a8adddf54b69965a7fd43d8eb0ddda7701/libraries/protocol/include/hive/protocol/config.hpp#L191-L199", ["settlement"]),
        ],
      },
      docs: [sourceRef("Hive HBD", "https://hive.io/hbd/", ["route", "capacity", "fees", "settlement"])],
    }),
    "zsd-zephyr-protocol": defineReviewedCollateralConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
      outputAssets: ["asset:zeph"],
      executionModel: "rules-based-nav",
      outputAssetType: "mixed-collateral",
      reviewedAt: REVIEWED_EXIT_CREDIT_AT,
      costModel: fixedFee(
        10,
        "Zephyr's consensus RingCT verification deducts a fixed 0.1% conversion fee from the ZSD/ZEPH exchange rate on every REDEEM_STABLE conversion",
      ),
      docs: [
        sourceRefRouteCapacityFees("Zephyr repository overview", "https://github.com/ZephyrProtocol/zephyr"),
        sourceRef(
          "Zephyr RingCT conversion-fee source (pinned)",
          "https://github.com/ZephyrProtocol/zephyr/blob/67c5f53b878fef41fb5e74c4382d5b7a2f37fd8a/src/ringct/rctSigs.cpp",
          ["fees"],
        ),
        sourceRef("Zephyr conversions dashboard", "https://zephyrprotocol.com/network/conversions", ["route", "fees"]),
        sourceRef("Zephyr integration documentation", "https://zephyrprotocol.com/documentation", [
          "route",
          "access",
          "settlement",
        ]),
      ],
    }),
    "usdn-smardex": defineCollateralConfig({
      reviewedAt: "2026-12-25",
      capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["asset:wsteth"] },
      outputAssets: ["asset:wsteth"],
      settlementModel: "same-day",
      executionModel: "rules-based-nav",
      outputAssetType: "bluechip-collateral",
      costModel: documentedVariableFee(
        "The SMARDEX vault charged 4 bps at Ethereum block 26709462. Governance can raise the fee to 2,000 bps. Gas, Pyth oracle fees and the refundable 0.15 ETH security deposit are separate.",
        "formula",
      ),
      docs: [
        sourceRefFull(
          "SMARDEX USDN protocol",
          "https://docs.smardex.io/ultimate-synthetic-delta-neutral/the-usdn-protocol",
        ),
        sourceRef(
          "SMARDEX USDN protocol fees (reviewed 2026-10-03)",
          "https://docs.smardex.io/ultimate-synthetic-delta-neutral/the-usdn-protocol/fees/protocol-fees",
          ["fees"],
        ),
        sourceRef(
          "SMARDEX UsdnProtocolActionsUtilsLibrary._checkImbalanceLimitWithdrawal (verified source)",
          "https://raw.githubusercontent.com/SmarDex-Ecosystem/usdn-contracts/main/src/UsdnProtocol/libraries/UsdnProtocolActionsUtilsLibrary.sol",
          ["route", "capacity", "settlement"],
        ),
      ],
    }),
    "jpydf-deltaforesight": defineReviewedCollateralConfig("2026-11-27", {
      outputAssetType: "mixed-collateral",
      outputAssets: ["asset:dusdc", "asset:dwsteth"],
      costModel: documentedVariableFee(
        "The redemption fee is a 50 bps (0.50%) minimum plus a base rate that halves every 6 hours, up to 100%. It was 50 bps on 2026-11-27. Redemptions pay dUSDC or dwstETH. Converting these to USDC or wstETH may take 3 days when vault funds run short.",
        "formula",
      ),
      routeStatus: "open",
      docs: [
        sourceRefFull(
          "JPY DeFi Redemptions",
          "https://jpydf.gitbook.io/jpy-defi/borrowing-and-trove-management/redemptions.md",
        ),
        sourceRef(
          "JPY DeFi dToken custody and in-kind withdrawal buffer",
          "https://jpydf.gitbook.io/jpy-defi/collateral-and-pricing/dtoken.md",
          ["route", "capacity", "settlement"],
        ),
        sourceRef(
          "JPY DeFi Collateral Assets and branch parameters",
          "https://jpydf.gitbook.io/jpy-defi/collateral-and-pricing/collateral-assets.md",
          ["route", "capacity", "settlement"],
        ),
        sourceRef(
          "JPY DeFi Oracle price checks and 30-hour JPY/USD redemption cutoff",
          "https://jpydf.gitbook.io/jpy-defi/collateral-and-pricing/oracle.md",
          ["route", "access", "settlement"],
        ),
        sourceRef(
          "JPY DeFi Contract Addresses",
          "https://jpydf.gitbook.io/jpy-defi/technical-information/contract-addresses.md",
          ["route", "access"],
        ),
        sourceRef(
          "Verified Ethereum CollateralRegistry source",
          "https://etherscan.io/address/0x9bd92516f419965da7f3670aca5d070f9721e319#code",
          ["route", "fees", "access"],
        ),
      ],
    }),
    "bnbusd-sigma-money": defineCollateralConfig({
      reviewedAt: "2026-11-27",
      capacityModel: { kind: "unquantified" },
      routeStatus: "unknown",
      outputAssetType: "mixed-collateral",
      outputAssets: ["asset:slisbnb"],
      costModel: fixedFee(
        50,
        "Sigma Money charges a 0.5% (50 bps) redemption fee, matching its published risk parameters. Gas and the cost of converting the payout to slisBNB are separate.",
      ),
      docs: [
        sourceRefFull("Sigma Money Redemption mechanics", "https://docs.sigma.money/risk-management/peg-protection/redemption"),
        sourceRefFull("Sigma Money Risk Parameters", "https://docs.sigma.money/risk-management/risk-parameters"),
        sourceRefFull(
          "Verified Sigma PoolManager redeem() source (Sourcify exact match)",
          "https://sourcify.dev/server/v2/contract/56/0xa9cab826b5b471bdcae7186cfe988327fe873929?fields=sources",
        ),
        sourceRef("Sigma Money Fee Structure", "https://docs.sigma.money/sigma-money-mechanism/fee-structure", ["fees"]),
      ],
    }),
  }),
];

const FINALIZED_COLLATERAL_REDEEM_BACKSTOP_REGISTRY = finalizeBackstopRegistry(
  COLLATERAL_REDEEM_REGISTRY_ENTRIES,
  [
    {
      stablecoinIds: [
        "feusd-felix",
        "meusd-mezo",
        "nect-beraborrow",
        "usdq-quill",
        "usdaf-asymmetry",
        "reusd-resupply",
        "satusd-river",
      ],
    },
    { stablecoinIds: ["ussd-sonic-labs", "usdp-parallel"], reviewedAt: REVIEWED_REMEDIATION_AT },
    { stablecoinIds: ["hbd-hive"], reviewedAt: REVIEWED_HIVE_HBD_AT },
  ],
);

export const COLLATERAL_REDEEM_BACKSTOP_ENTRIES = FINALIZED_COLLATERAL_REDEEM_BACKSTOP_REGISTRY.entries;
