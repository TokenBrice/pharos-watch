import type { RedemptionBackstopConfig } from "./shared";
import { defineBatch, defineConfigFamily, defineRecordEntries, finalizeBackstopRegistry } from "./factory";
import {
  collateralRedeemBase,
  documentedBoundSupplyFull,
  documentedVariableFee,
  undisclosedReviewedFee,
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
  accessModel: "whitelisted-onchain",
  holderEligibility: "whitelisted-primary",
  settlementModel: "queued",
  executionModel: "rules-based-nav",
  outputAssetType: "stable-single",
  outputAssets: ["xaut-tether"],
  costModel: fixedFee(10, "Published native BNB XAUt redemption fee is 0.1%; gas and any bridge costs are separate"),
  docs: [
    sourceRef("Unitas XGLD native redemption", "https://docs.unitas.so/overview/xgld.md", ["route", "capacity", "access", "fees", "settlement"]),
    sourceRef("Unitas XGLD Base-to-BNB redemption prerequisite", "https://docs.unitas.so/guides/how-to-bridge-xgld.md", ["route", "access"]),
    sourceRef("Unitas XGLD primary and secondary access guide", "https://docs.unitas.so/guides/how-to-buy-xgld.md", ["route", "access"]),
  ],
  notes: [
    "Whitelisted native BNB holders redeem to XAUt 0x21cAef8A43163Eea865baeE23b9C2E327696A3bf, not physical gold or USD. The seven-day cooldown is not an end-to-end completion SLA. Base holders must bridge to BNB. No measured funded capacity, static buffer or full-supply bound is inferred.",
    "Primary-access whitelisting does not imply restrictions on local XGLD holder transfers. The issuer's purchase guide separately identifies LI.FI/EIP-7702 and PancakeSwap secondary access; those interfaces establish neither an exact-capable DEX model nor same-notional exit capacity. The issuer guides still name only BNB and Base; independently reviewed Ethereum and Mantle representations are not asserted to have direct native redemption.",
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
  notes: [
    "Mento CDP-backed FX stables are modeled as on-chain collateral redemptions into USDm collateral rather than issuer fiat redemption.",
    "Live reserve sync checks FPMM payout inventory, trading limits and a same-block quote. A scheduled FX closure can publish a delayed inventory bound after an independent breaker check. Immediate capacity requires a successful quote after reopening.",
    "Output declared 2026-07-19: Mento V3 CDP docs name USDm as the collateral asset of the FX-stable CDP/FPMM path, so the redemption pays USDm (tracked cusd-celo), mirroring the jpym-mento precedent; declaration was previously blocked on cusd-celo being untracked.",
  ],
});

// The remaining Broker/BiPoolManager FX routes use a pool spread.
const mentoBrokerPoolRedeemConfig: RedemptionBackstopConfig = defineLiveCollateralConfig({
  reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT,
  outputAssetType: "stable-single",
  outputAssets: ["cusd-celo"],
  costModel: documentedVariableFee(
    "Mento broker pool spread, set on-chain per pool (PoolConfig.spread, currently 5 bps on USDm stable pools per MGP-13); live telemetry supplies the current bps",
    "formula",
  ),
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
    sourceRef("Mento V3 addresses", "https://docs.mento.org/mento-v3/build/deployments/addresses", ["route", "access"]),
    sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity"]),
    MENTO_BIPOOLMANAGER_DOC,
    MENTO_V3_DOC,
  ],
  notes: [
    "Mento V3 docs describe FX stables as USDm-collateralized Liquity v2-style CDP debt, with normal redemptions following the CDP branch mechanics.",
    "FX market-hours gating can temporarily block normal redemptions and close-trove operations; current docs list Friday 21:00 UTC through Sunday 23:00 UTC plus specified holidays.",
    "Live reserve sync now enumerates the coin's Mento Broker/BiPoolManager pool (getExchangeIds/getPoolExchange) each run and reports the current counter-asset bucket depth and pool spread as direct redemption capacity and fee, replacing the prior documented-bound/eventual-only model.",
    "Output declared 2026-07-19: the coin's Broker/BiPoolManager pool pairs the FX stable against USDm (verified on-chain: every FX exchange settles in the USDm token, the rebranded cUSD), so the redemption pays USDm (tracked cusd-celo); declaration was previously blocked on cusd-celo being untracked.",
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
        "Mento V3 FPMM lpFee plus protocolFee, read on-chain for each admitted USDC/USDT pool; the highest fee is reported",
        "formula",
      ),
      docs: [
        sourceRefRouteCapacity("Mento V3 reserve docs", "https://docs.mento.org/mento-v3/dive-deeper/the-reserve"),
        sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity"]),
        MENTO_BIPOOLMANAGER_DOC,
        MENTO_V3_FPMM_DOC,
        MENTO_V3_DOC,
      ],
      notes: [
        "Mento V3 documents USDm (the tracked cusd-celo asset) as Reserve-backed, while its direct FPMM swap route returns the configured counter asset at the oracle rate minus fees.",
        "Live reserve sync checks the two reviewed V3 USDm/USDC and USDm/USDT pools at one block. Capacity is below output inventory and stored reserves, and is admitted only when both token trading limits and the oracle quote support that amount; the highest pool fee is reported.",
      ],
    },
    {
      id: "ceur-celo",
      outputAssets: ["cusd-celo"],
      reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_AT,
      outputAssetType: "stable-single" as const,
      ...mentoFxFpmmFees,
      docs: [
        sourceRefRouteCapacity("Mento V3 reserve docs", "https://docs.mento.org/mento-v3/dive-deeper/the-reserve"),
        sourceRef("Mento reserve dashboard", "https://reserve.mento.org/", ["capacity"]),
        mentoFpmmImplementation,
        MENTO_V3_FPMM_DOC,
        MENTO_V3_DOC,
      ],
      notes: [
        "Mento V3 documents EURm as Reserve-backed, while the current Celo FPMM direct holder route swaps EURm into USDm (tracked as cusd-celo) at the oracle rate minus fees.",
        "The EURm/USDm FPMM requires a current quote for immediate capacity. Scheduled closures can retain a delayed inventory bound subject to trading limits and the independent breaker check.",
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
      notes: [
        "GBPm is a mento-protocol/bold (Liquity v2 fork) CDP branch collateralized by USDm.",
        "Live reserve sync now reads the branch's ActivePool debt against GBPm total supply each run, reporting the resulting ratio as direct redemption capacity, and CollateralRegistry.getRedemptionRateWithDecay() as the current redemption fee.",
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
  ...defineBatch(["chfm-mento"], mentoFpmmPoolRedeemConfig, {
    sourceFilePath: SOURCE_FILE_PATH,
  }),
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
        "BrandedCustodian redeemFee() is owner-configurable (<100%) with no contract fee cap; it read 0 at Somnia block 480098756 (2026-12-01T23:06:16Z). Live escrow-balance telemetry reads redeemFee() each run rather than assuming a permanent zero bound. Gas and downstream frxUSD issuer costs are separate.",
        "formula",
      ),
      reviewedAt: "2026-10-15",
      docs: [
        sourceRefFull("USD Somnia holder redemption", "https://somnia.network/usdso-stablecoin"),
        sourceRefFull("Verified BrandedCustodian implementation", "https://explorer.somnia.network/api/v2/smart-contracts/0xd2478f5db285e7d4f1a260c9f142168124d02370"),
        sourceRef("USDso issuer terms", "https://somnia.network/usdso-terms-of-service", ["access"]),
      ],
      notes: [
        "This configured reserve-sync feed and its capacity evidence cover Somnia-local custody only. The other twenty reviewed native deployments and cross-chain transfers have no integrated exact-route execution/cost feed here; this route is not a whole-product or cross-chain exit certificate.",
        "The BrandedCustodian burns caller-owned USDso with allowance and returns Somnia frxUSD. Token freezes, available custody and isolated-backing configuration govern execution; isolatedBackingEnabled was false at Somnia block 439069606 (2026-10-15T10:43:10Z).",
        "Matching local frxUSD custody and child supply at Somnia block 439069606 (2026-10-15T10:43:10Z) is backing evidence, not a perpetual full-supply capacity bound or downstream fiat promise. Capacity requires fresh exact-custodian frxUSD redemption telemetry; no static fallback is configured.",
        "Without fresh exact-route telemetry, capacity remains missing rather than an observed zero.",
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
      notes: [
        "Any Filecoin holder may redeem into FIL when system TCR is at least 110% and the oracle is valid. Redemptions select eligible Troves by collateral ratio; a partial redemption stops before violating the 200 USDFC residual Trove debt floor. That floor is not a holder-wide minimum.",
        "Executable capacity needs current eligible Trove debt, collateral and oracle state for the exact request. Gross ActivePool debt and collateral totals are backing diagnostics, not redeemable capacity; the native-pool reader supplies fee and route status only.",
        "FIL redemption capacity remains unquantified rather than an observed zero; no historical capacity or full-supply fallback is configured.",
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
      notes: [
        "Fresh live reserve metadata reads Liquity v2 ActivePool branch debt as the current direct redemption-capacity bound; if that on-chain snapshot is unavailable, the route is left unrated instead of using a full-supply fallback",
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
      notes: [
        "Fresh live reserve metadata reads Liquity v1 TroveManager system debt as the current direct redemption-capacity bound; if that on-chain snapshot is unavailable, the route is left unrated instead of using a full-supply fallback",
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
      notes: [
        "Fee-only correction reviewed 2026-10-20: Felix documents min(0.5% + baseRate, 100%), not a generally fee-free route. Fresh reserve metadata may supply the current on-chain fee; the documented formula alone is not an evaluated same-notional cost or executable capacity. Original route review start is retained.",
      ],
    }),
    "meusd-mezo": defineCollateralConfig({
      outputAssets: ["asset:btc"],
      capacityModel: { kind: "unquantified" },
      v9RouteReviewTerms: {
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity"],
        rationale: "Gross ActivePool debt and BTC collateral do not identify executable eligible-Trove redemption capacity for the requested holder amount. The native-pool reader supplies fee and route diagnostics only; no supply-sized or historical capacity bound is inferred.",
        reviewedAt: "2026-10-15",
        docs: [sourceRefFull("Mezo MUSD redemption guide", "https://mezo.org/docs/developers/musd/musd-redemptions")],
      },
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      costModel: fixedFee(75, "75 bps standard; 0 bps when redeeming against your own debt"),
      docs: [
        sourceRefRouteCapacityFees("Mezo MUSD overview", "https://mezo.org/docs/users/musd/"),
        sourceRef("Mezo MUSD redemption guide", "https://mezo.org/docs/developers/musd/musd-redemptions", [
          "route",
          "capacity",
          "fees",
          "access",
        ]),
      ],
      notes: [
        "Fresh native-pool telemetry supplies BTC backing totals, TCR/MCR route status and the on-chain redemption-rate read. Gross ActivePool debt is not executable eligible-Trove capacity; capacity stays unquantified, not an observed zero or full-supply fallback.",
      ],
    }),
    "nect-beraborrow": defineLiveCollateralConfig({
      reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
      costModel: documentedVariableFee(LIQUITY_STYLE_REDEMPTION_FEE, "formula"),
      docs: [
        sourceRefRouteCapacityFees(
          "Beraborrow NECT peg docs",
          "https://beraborrow.gitbook.io/docs/nect-stablecoin/redemptions/usdnect-peg",
        ),
      ],
      notes: [
        "Fresh live reserve metadata reads Beraborrow's Liquity v2-style ActivePool branch debt as the current direct redemption-capacity bound; if that on-chain snapshot is unavailable, the route is left unrated instead of using a full-supply fallback",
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
      notes: [
        "Tracked metadata describes direct oracle-priced collateral redemption when fxUSD trades below peg; current model scores that primary onchain redemption rail rather than Curve secondary liquidity",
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
      outputAssets: ["asset:weth", "asset:wsteth", "asset:weeth", "asset:scr"],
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
      notes: [
        "Modeled as a Liquity V2-style collateral redemption route on Flare; lowest-rate troves are redeemed first when CDP trades below peg.",
        "Output-only correction reviewed 2026-10-20 at Flare block 72587009 (2026-10-20T22:23:33Z; hash 0x5dbc01dcb1ef538f77ddf676f7d368e6d25c1b3725d5ef649a6dafc55f301af5; observed 2026-10-20T22:23:35.904Z): CollateralRegistry 0x9474206bc035d03d142264fd9913d1d51246d3ac retains verified implementation 0x9cbb9b5376f2ecf281ff66bba8fe2d70f48138f4. totalCollaterals() is 4 and getToken(0..3) returns the exact FXRP, WFLR, stXRP and sFLR collateral tokens. The original route review start is retained. Gross branch debt and collateral are diagnostics, not proof of eligible-Trove same-notional execution: the redemption loop filters redeemable branches, truncates requests to unbacked debt when nonzero, and is iteration-limited.",
      ],
    }),
    "ausdt-tether-alloy": defineReviewedCollateralConfig("2026-04-20", {
      accessModel: "whitelisted-onchain",
      outputAssetType: "bluechip-collateral",
      costModel: fixedFee(
        25,
        "Alloy CMPVault MINT_OPENING_RETURN_FEE() returns 0xfa, which is 25 bps on the contract's 1e5 fee scale; docs identify this parameter as the return fee",
      ),
      docs: [
        sourceRefRouteCapacity("Alloy vault docs", "https://docs.alloy.tether.to/alloy-by-tether/alloy-by-tether-vaults"),
        sourceRef(
          "Alloy aUSDT mint docs",
          "https://docs.alloy.tether.to/alloy-by-tether/alloy-by-tether-vaults/ausdmnt",
          ["route", "fees"],
        ),
        sourceRef("Alloy Ethereum deployments", "https://dev.alloy.tether.to/deployments/ethereum-mainnet", [
          "capacity",
        ]),
      ],
      notes: [
        "A holder needs Alloy verification and usable CMP collateral access to exercise the onchain return path; route scoring reflects whitelisted collateral redemption rather than public fiat redemption",
        "Live reserve sync reads the current XAUT vault balance and aUSDT total supply, but current redemption capacity is still modeled as documented eventual system redeemability until Alloy exposes per-account/current redeemable-capacity telemetry",
      ],
    }),
    "ussd-sonic-labs": defineLiveCollateralConfig({
      outputAssetType: "stable-single",
      outputAssets: ["frxusd-frax"],
      reviewedAt: REVIEWED_EXIT_CREDIT_AT,
      costModel: documentedVariableFee(
        "The verified Sonic BrandedCustodian exposes an owner-settable redeemFee() (<100%) with no contract fee cap; live escrow-balance telemetry reads redeemFee() each run (0 at Sonic block 77432523 and re-verified 2026-12-01) rather than assuming a permanent zero bound. Gas and downstream frxUSD issuer costs are separate.",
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
      notes: [
        "Sonic's public page describes a broader upstream supported-USD-asset set, but the deployed direct holder route is the USSD BrandedCustodian. At Sonic block 77432523 its custodianTkn() returned Sonic frxUSD (0x80Eede496655FB9047dd39d9f418d5483ED600df).",
        "Fresh reserve telemetry reads the BrandedCustodian's totalAssets() (its frxUSD balance) as the live executable exit bound; when the read is unavailable the route is left unrated instead of assuming full-supply immediacy.",
        "Re-read 2026-08-12 at Sonic block 77432523: totalAssets() and frxUSD.balanceOf(custodian) both returned 2,081,316.47, confirming the escrow read measures the asset the redemption pays out; redeemFee() was still 0 and paused() reverts, so the verified source exposes no pause surface.",
      ],
    }),
    "reusd-resupply": defineLiveCollateralConfig({
      reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT,
      outputAssetType: "mixed-collateral",
      outputAssets: ["asset:crvusd", "asset:frxusd"],
      costModel: fixedFee(100, "Communal redemption model with 1% fee establishing a price floor"),
      docs: [
        sourceRefRouteCapacityFees("Resupply stability mechanics", "https://docs.resupply.fi/resupply-protocol/stability-mechanics"),
        sourceRefRouteCapacity(
          "Resupply collateralized debt positions",
          "https://docs.resupply.finance/resupply-protocol/collateralized-debt-positions",
        ),
        sourceRef("Resupply app", "https://resupply.fi/redeem", ["route", "capacity", "settlement"]),
      ],
      notes: [
        "Fresh Resupply pair telemetry reads RedemptionHandler.getMaxRedeemableDebt() and the permissionless guard state as the current executable capacity bound; when the guard is closed, the route stays visible but does not enter or uplift V9 Exit",
        "Output declared 2026-07-19: Resupply docs state all reUSD collateral backing consists of crvUSD supplied to Curve Lend or frxUSD supplied to Frax Lend, and the redeemer chooses which pools to redeem against, so the payout is the chosen pools' crvUSD/frxUSD-denominated lending collateral.",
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
        "Parallelizer proportional basket redemption returns collateral valued at amount x yRedemptionCurve[last] at collateral ratio >= 100% (0.995 across all four deployments at 2026-12-01 pinned blocks, a 50 bps haircut despite the docs' 'fair value' wording) and amount x CR x piecewise penalty below 100%. Curves are DAO-set; live reserve telemetry prices a 1,000-USDp quoteRedemptionCurve() at each vault's redemption oracle values and publishes the maximum across unpaused deployments.",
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
      notes: [
        "Output declared 2026-07-19: Parallel V3 docs state stablecoins can be burnt at oracle value for any asset in the backing (or redeemed pro-rata across it), and the implementation page lists the current per-chain backing set — frxUSD, sfrxUSD, USDe, sUSDe (Ethereum); USDS, sUSDS (Base); USDe, sUSDe (HyperEVM); USDC and the ygamiUSDC Silo Vault (Avalanche). The declared set is the full documented backing including the untracked ygamiUSDC vault token; the set is DAO-mutable.",
      ],
    }),
    "hyusd-hylo": defineReviewedCollateralConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
      capacityModel: { kind: "unquantified" },
      routeStatus: "suspended",
      routeSuspension: {
        routeId: "redemption:hyusd-hylo:collateral-redeem",
        channel: "Hylo exchange collateral redemption",
        suspendedAt: "2026-12-11",
        reviewedAt: "2026-12-12",
        reviewer: "Pharos Hylo incident review",
        reason: "Hylo activated its emergency pause after the hyloSOL pricing exploit. The protocol pause remained set at finalized Solana slot 480695318. Secondary trading is separate.",
        sources: [{
          url: "https://x.com/hylo_so/status/2131576253475946896",
          quote: "At 22:29 UTC, Hylo’s emergency pause mechanism was activated.",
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
      notes: [
        "Terms observed 2026-10-09T10:33:04Z by Sol curation campaign 2026-10-09 (Lane37Reservoir): V2 docs describe SOL-LST, cbBTC, HYPE and USDC pools. hyUSD USDC redemptions convert one for one less the configured fee, while volatile-pool redemption fees rise with collateral ratio and a redemption that would leave CR above the curve upper bound is not quoted.",
        "USDC redemption availability requires enough USDC and the Pyth USDC/USD price within its configured par tolerance, at most $0.001. The documentation's current 0.2% fee is mutable, so no static fee ceiling, current capacity, guaranteed settlement horizon or whole-liability coverage is authored.",
        "The official directory still labels the exchange V1 and xBTC TBD. Keep outputAssets unset until a complete identity-bound production route/output census is admitted. Documentation establishes fee mechanics, not current executable capacity; CodeExitDexProducer owns exact same-notional runtime evidence.",
      ],
    }),
    "fusd-freedom-dollar": defineReviewedCollateralConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
      outputAssets: ["asset:zano"],
      executionModel: "rules-based-nav",
      outputAssetType: "bluechip-collateral",
      costModel: undisclosedReviewedFee(
        "Freedom Dollar materials describe protocol conversion between fUSD and ZANO at the target dollar value; public materials reviewed do not publish one fixed redemption fee",
      ),
      docs: [
        sourceRefRouteCapacityAccess("Freedom Dollar overview", "https://www.freedomdollar.com/en"),
        sourceRef("Freedom Dollar mechanics", "https://www.freedomdollar.com/how-it-works", [
          "route",
          "capacity",
          "fees",
          "settlement",
        ]),
      ],
      notes: [
        "Freedom Dollar is modeled as decentralized protocol conversion into ZANO reserve value rather than issuer fiat redemption.",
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
      notes: [
        "Output re-reviewed 2026-11-24 against docs.riverai.inc/outro/deployed-contracts/*.md (replacing retired docs.river.inc URLs) and pinned on-chain SatoshiXApp/TroveManager reads across all 11 deployed chains (52 troveManagers[] entries / 49 unique proxies, 22 distinct on-chain collateral symbols, every app and branch debtToken() verified against tracked satUSD, and index==count verified reverting): Ethereum block 26481080 (6: WETH, WBTC, weETH, uniBTC, LBTC, enzoBTC), Arbitrum block 526949442 (3: WETH, WBTC, clBTC), Base block 61428082 (7: WETH, WBTC, cbBTC, clBTC x2, uniBTC x2), BSC block 135358389 (7: WBTC, BTCB, WBNB x2, ETH, SolvBTC, bfBTC; troveManagerCount(), debtToken(), and index==count revert verified at block 135358389, initial night count at block 135357807, symbols verified at block 135431998), Sonic block 83055076 (2: WETH, WBTC), BOB block 41323520 (11 entries / 8 unique proxies: WBTC x3, tBTC, SolvBTC, xSolvBTC [docs: solvBTC.BBN], FBTC, WETH x2, uniBTC x2), Bitlayer block 27743884 (2: WBTC, stBTC), BSquared block 41172621 (3: WBTC, uBTC [docs: stBTC], uniBTC), Hemi block 5803526 (6: WETH, hemiBTC, WBTC, iBTC, enzoBTC, uBTC), BEVM/GEB block 14222776 (2: WBTC, wstBTC), and X Layer block 76739991 (3: WETH, WBTC, xBTC [docs: cbBTC; on-chain OKX Wrapped BTC]). FactoryFacet branches remain governance-mutable.",
        "Fee model corrected 2026-08-12: the schedule is disclosed, not undisclosed. River documents the fee as `baseRate + 0.5%`, and the deployed TroveManager exposes it through `getRedemptionRate()`/`getRedemptionRateWithDecay()` as `min(redemptionFeeFloor + baseRate, maxRedemptionFee)`.",
        "No static fee bound is declared: `maxRedemptionFee` is a per-branch governance parameter constrained only by `maxRedemptionFee <= DECIMAL_PRECISION` (100%), so the documented ceiling is two orders of magnitude above the 200 bps admissible bound. The live adapter instead reads each branch's `getRedemptionRateWithDecay()` in the same run, so the current cost comes from telemetry rather than from a reviewed ceiling.",
        "Fresh reserve telemetry reads per-chain trove debt through the Satoshi app's `getGlobalSystemBalances()` as the executable exit bound, after checking that `debtToken()` still round-trips to this coin's own satUSD deployment and that the global TCR clears each branch MCR. The prior documented-bound full-supply model is dropped with no fallback: satUSD is largely bridged or Smart-Vault-minted rather than trove-backed, so total supply never described what the redemption engine could honor, and an unavailable read now leaves the route unrated instead of restoring that figure.",
      ],
    }),
    "doc-money-on-chain": defineCollateralConfig({
      outputAssets: ["asset:btc"],
      capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.95, confidence: "documented-bound" },
      reviewedAt: REVIEWED_EXIT_CREDIT_AT,
      costModel: documentedVariableFee(
        "Any holder can call MoC.redeemFreeDoc(uint256), which routes through MoCExchange.redeemFreeDoc with vendorAccount = address(0): vendor markup is zero and no interest applies, so the RBTC deduction is MoCInrate.commissionRatesByTxType(REDEEM_DOC_FEES_RBTC = 4) of the oracle-valued BTC amount (the MoC-token path, tx type 10, applies only with MoC balance and allowance). Rates are governance-set with no contract cap; live reserve telemetry reads both rates each run and publishes the larger.",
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
      notes: [
        "Money On Chain documents a permissionless DOC -> RBTC redemption path for the BTC-backed system, so Pharos models the direct collateral exit rather than relying only on secondary-market liquidity",
        "Fresh reserve telemetry reads MoCState.freeDoc() — the DOC amount currently redeemable through redeemFreeDoc — identity-bound to the tracked DOC token through the MoC connector; the 95% documented ratio applies only when the live read is unavailable.",
        "Verified 2026-08-12: MoCState 0xb9C42EFc8ec54490a37cA91c423F7285Fa01e257 returned freeDoc() = 2,874,833.75, its connector() and the connector's docToken() resolved to the tracked Rootstock DOC deployment, and the probe's pause target read false. The documented fallback stays because DOC is also deployed on Arbitrum and Ethereum while only the Rootstock-local balance is redeemable, and Rootstock exposes a single public RPC.",
      ],
    }),
    "usbd-bima": defineReviewedCollateralConfig("2026-10-09", {
      outputAssets: ["asset:btc"],
      outputAssetType: "mixed-collateral",
      costModel: documentedVariableFee(
        "Collateral redemption fee = min(redemptionFeeFloor + updated baseRate, maxRedemptionFee); baseRate decays using the branch's minuteDecayFactor and increases by half the redeemed debt fraction before the fee is charged. Sunsetting branches charge zero. Current branch parameters and same-notional execution must be observed; no fixed floor or half-life is assumed",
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
      notes: [
        "The published mainnet implementation permits branch-specific redemptionFeeFloor, maxRedemptionFee and minuteDecayFactor parameters. redeemCollateral updates baseRate using this redemption's drawn collateral and starting debt supply before calculating the fee, so getRedemptionRateWithDecay alone is not a same-notional execution quote.",
        "Docs also describe a PSM against USDC, USDP, and GUSD, but the primary modeled exit is direct redemption into BTC-derivative vault collateral",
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
          "https://eth.blockscout.com/address/0xB4fF7412f08C22d7381885e8BdA9EE9825092fd1?tab=contract",
          ["route", "capacity", "fees", "settlement"],
        ),
      ],
      notes: [
        "The modeled holder exit is the permissionless StablecoinBridge burn rail, not position collateral: each bridge burns dEURO and atomically transfers its configured Euro stablecoin after decimal conversion.",
        "Live reserve sync identity-gates all nine registry bridges against their exact underlying token, underlying decimals, the tracked dEURO contract, and dEURO isMinter(bridge), then sums idle underlying inventory. Any failed read or identity mismatch withholds the entire redemption telemetry block; there is no supply-ratio or fixed-USD fallback.",
        "Verified at Ethereum block 25737329: EURT 0; EURS 0.51; VEUR 0; EURC 456,236.347273; EURR 0; EUROP 0; EURI 0.121078948117731513; EURE 56.444074572681000575; EURA 0.013878229134009314. All eur() and dEURO() identities, token decimals, and isMinter checks passed; total idle inventory was 456,293.436304749932741402 EUR.",
        "Capacity is stored in USD as required by reserve-sync metadata. The adapter derives EUR/USD from the same dEURO price payload as price.usd / price.eur, avoiding a false 1 EUR = 1 USD assumption; the live review reference was 1.150811321981997 USD/EUR ($525,107.65 capacity).",
        "The basket remains unresolved under the July 2026 completeness rule. EURS, EURC, EURR, EUROP, and EURI map to exact tracked deployments; EURT, VEUR, EURA, and the legacy Ethereum EURE token at 0x3231...273f do not, so publishing only the five tracked members would falsely resolve the nine-member route.",
        "Blockscout verified six bridge deployments as StablecoinBridge with the fee-free burn path; Sourcify exact runtime/creation matches verified the three deployments absent from Blockscout source (EURR, EUROP, EURA).",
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
        "YamatoRedeemerV5 (verified source behind Yamato.redeemer() at Ethereum block 26114984, reviewed 2026-10-03): ordinary holder redemption returns both the effective ETH payout and the gas compensation to the redeeming sender, so there is no net protocol redemption haircut; network gas and base-unit rounding apply",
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
      notes: [
        "On-chain redemption redeems 1 CJPY for 1 JPY worth of ETH from the riskiest pledge, providing a permissionless hard floor",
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
      notes: [
        "Youves is modeled through the holder conversion right, not borrower repayment: uUSD holders can announce conversion and sell locked uUSD against eligible collateral after the 24-hour window unless a minter volunteers sooner",
        "Vaults above the holder conversion barrier cannot be selected, so the route is a documented stress-floor mechanism with execution constraints rather than an instant redeem-all buffer",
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
      notes: [
        "HBD is modeled as a protocol conversion route rather than a fiat issuer rail: holders can convert HBD through Hive mechanics, but the output and haircut behavior depend on protocol debt-ratio conditions",
      ],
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
    "djed-coti": defineReviewedCollateralConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
      outputAssets: ["asset:ada"],
      outputAssetType: "mixed-collateral",
      executionModel: "rules-based-nav",
      costModel: documentedVariableFee(
        "The official Cardano DJED mainnet app publishes a stablecoin-selling multiplier of 197/200 and separate operator-fee parameters: ratio 1/400, minimum 5.15 ADA and maximum 25 ADA (public API reviewed 2026-10-09). Buy/sell prices include the base fee. An unauthenticated 100,000-DJED burn quote returned 414,457.628544 ADA before a 25 ADA operator fee, and approximately 414,432.628544 ADA after that fee. These are current quote/model observations, not a timeless all-in bps fee or a guarantee of execution. Request/network charges, minimum-ADA return semantics, independent ADA valuation and same-notional production readback remain separate; never model the complete route as fixedFee(150).",
        "formula",
      ),
      docs: [
        sourceRefFull("Djed app", "https://app.djed.xyz/"),
        sourceRefFull(
          "Djed mainnet announcement",
          "https://cotinetwork.medium.com/djed-is-now-available-on-mainnet-9a2ac66daea4",
        ),
        sourceRef("DJED mainnet burn quotation (reviewed 2026-10-09)", "https://djed.xyz/djed", ["route", "fees"]),
        sourceRef("DJED mainnet public fee parameters (reviewed 2026-10-09)", "https://api.djed.xyz/stable-coin-params", ["fees"]),
        sourceRef("DJED mainnet same-notional selling-price API", "https://api.djed.xyz/user/stablecoin/stablecoin-selling-price", ["fees"]),
      ],
      notes: [
        "Modeled as Cardano protocol collateral redemption into ADA reserves, with SHEN reserve-ratio constraints rather than issuer fiat redemption.",
      ],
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
      notes: [
        "Zephyr implements a Djed-inspired native reserve where users can mint or redeem ZSD against ZEPH base-coin collateral, with oracle and reserve-ratio rules governing execution",
        "Modeled as protocol collateral redemption into ZEPH rather than issuer fiat redemption; Pharos does not currently have native Zephyr-chain reserve telemetry, so capacity remains source-reviewed documented-bound",
        "Fee bound declared 2026-08-12: the pinned source computes `conversion_fee = exchange_128 / 1000` in the REDEEM_STABLE branch, a fixed 10 bps deduction enforced by consensus rather than a governance-settable parameter. The branch is gated on `hf_version >= HF_VERSION_V5` (5) and Zephyr mainnet has run hard fork 11 since block 536000 (June 2025), so 10 bps is the fee in force today; the pre-HF5 200 bps path is unreachable. This mirrors the ZYS bound shipped in v4.33 from the same consensus source.",
        "The fee bound is separate from the reserve-ratio haircut: below full collateralization the protocol keeps redemption enabled but pays out at reserve divided by circulating ZSD, which the capacity model rather than the cost model represents.",
      ],
    }),
    "usdn-smardex": defineReviewedCollateralConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
      outputAssets: ["asset:wsteth"],
      settlementModel: "days",
      executionModel: "rules-based-nav",
      outputAssetType: "bluechip-collateral",
      costModel: fixedFee(
        4,
        "SMARDEX docs charge a 0.04% vault fee (_vaultFeeBps) on each USDN deposit or withdrawal, and getVaultFeeBps() returned 4 at Ethereum block 26114894 (2026-10-03); gas, Pyth oracle, and security-deposit contingencies are separate",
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
      ],
      notes: [
        "Modeled as a collateral redemption route into wstETH-backed vault value; protocol imbalance and validation windows can delay or restrict execution.",
      ],
    }),
    "hchf-hedera-swiss-franc": defineReviewedCollateralConfig("2026-08-13", {
      outputAssets: ["asset:hbar"],
      costModel: documentedVariableFee(
        "HLiquity redemption fee is dynamic; _calcRedemptionRate in the registry-identified source version 30f7253f635f6015267b0fcdb5554d259b76e5db (2024-05-18) caps the protocol fee at 100%; this is a ceiling, not the current rate",
        "formula",
      ),
      v9RouteCostTerms: {
        feeBpsMax: 10_000,
        publishedFeeSchedule: {
          reviewedAt: "2026-10-10",
          reviewer: "Sol curation campaign 2026-10-11 (K4ExitTermsModel)",
          docs: [sourceRef("HLiquity registry-identified _calcRedemptionRate 100% ceiling", "https://raw.githubusercontent.com/SwisscoastAG/HLiquity/30f7253f635f6015267b0fcdb5554d259b76e5db/packages/contracts/contracts/TroveManager.sol", ["fees"])],
          rationale: "The exact registry-identified source caps redemptionFeeFloor plus post-redemption baseRate at DECIMAL_PRECISION. The 100% conservative deduction ceiling is valid without sampling state or assuming a fixed minimum; at this bound no positive output survives. Execution, Hedera transaction costs and capacity remain unproved.",
        },
      },
      routeStatus: "open",
      docs: [
        sourceRef("HLiquity overview", "https://docs.hliquity.org/overview/overview", ["route", "access"]),
        sourceRefFull(
          "HLiquity redemptions and HCHF price stability",
          "https://docs.hliquity.org/deep-dive/redemptions-and-hchf-price-stability",
        ),
        sourceRef("HLiquity borrowing", "https://docs.hliquity.org/deep-dive/borrowing", ["capacity", "route"]),
        sourceRef("HLiquity Stability Pool and liquidations", "https://docs.hliquity.org/deep-dive/stability-pool-and-liquidations", [
          "capacity",
        ]),
        sourceRef("HLiquity contract registry", "https://docs.hliquity.org/fundamentals/token-ids-pools-contracts", [
          "route",
          "access",
        ]),
        sourceRef("HLiquity verified source repository", "https://github.com/SwisscoastAG/HLiquity", [
          "route",
          "access",
          "settlement",
        ]),
        sourceRef(
          "HLiquity registry-identified TroveManager source (2024-05-18; fee ceiling reviewed 2026-10-07)",
          "https://github.com/SwisscoastAG/HLiquity/blob/30f7253f635f6015267b0fcdb5554d259b76e5db/packages/contracts/contracts/TroveManager.sol#L1396-L1401",
          ["fees"],
        ),
        sourceRef("Hedera mainnet mirror-node API", "https://mainnet-public.mirrornode.hedera.com", [
          "capacity",
          "route",
        ]),
      ],
      notes: [
        "Any HCHF holder can redeem against the lowest-collateral-ratio Troves; HCHF is burned and the protocol transfers face-value HBAR to the redeemer.",
        "supply-full is the eventual system bound, not a guaranteed hot buffer: same-block capacity depends on current open Troves and their collateral.",
        "Capacity scope reviewed 2026-10-07: entire-system debt and TCR/MCR establish liabilities and a system gate, not immediately redeemable net debt. Below-MCR troves, gas compensation, minimum-net-debt constraints and partial-redemption termination prevent using system debt as executable capacity. The configured HBAR route remains supply-full/documented-bound eventual-only until an exact eligible-trove or request observer exists.",
        "Fee ceiling reviewed 2026-10-07: the registry identifies HCHF token 0.0.6070123 and source version 30f7253f635f6015267b0fcdb5554d259b76e5db; _calcRedemptionRate caps the dynamic protocol charge at 100%. This adverse ceiling does not claim a current fee or include Hedera network costs.",
      ],
    }),
    "euro3-3a-dao": defineCollateralConfig({
      outputAssetType: "mixed-collateral",
      outputAssets: [
        "asset:wmatic",
        "asset:usdc.e",
        "asset:weth",
        "asset:wbtc",
        "asset:wsteth",
        "asset:dai",
        "asset:meusdc",
        "asset:meusdt",
        "asset:meweth",
        "asset:mewsteth",
        "asset:mewbtc",
      ],
      capacityModel: {
        kind: "supply-ratio",
        ratio: 0.40290081,
        confidence: "heuristic",
        basis: "full-system-eventual",
      },
      costModel: documentedVariableFee(
        "Polygon Vault.calcRedeem charges floor(oracle-valued collateral * redemptionRate / 1e18), with the factory setter capped at 1%. Linea first adds floor(oracle-valued collateral * redemptionKickback / 1e18), then charges floor(that increased amount * redemptionRate / 1e18); its factory redemptionRate is capped at 10%, but VaultExtraSettings.setRedemptionKickback has no numerical cap. The complete caller payment is debtRepaid plus feeCollected. A historical zero redemptionRate is neither a complete Linea cost observation nor a permanent route-wide fee ceiling; exact vault, collateral, current parameters, valuation and gas require same-notional producer observation",
        "formula",
      ),
      reviewedAt: "2026-08-13",
      docs: [
        sourceRef("3A DAO redemptions", "https://docs.3adao.org/3a-protocol/protocol-documentation/lending/redemptions", [
          "route",
          "access",
          "fees",
        ]),
        sourceRef(
          "3A DAO collateral interaction reference",
          "https://docs.3adao.org/3a-protocol/technical-documentation/smart-contracts/interacting-with-contracts/adding-and-removing-collateral",
          ["route", "settlement"],
        ),
        sourceRef("3A DAO EURO3 price stability", "https://docs.3adao.org/3a-protocol/protocol-documentation/euro3-coin/euro3-price-stability", [
          "route",
        ]),
        sourceRef(
          "Polygon contract registry",
          "https://docs.3adao.org/3a-protocol/technical-documentation/smart-contracts/polygon-mainnet-contracts",
          ["route", "access"],
        ),
        sourceRef(
          "Linea contract registry",
          "https://docs.3adao.org/3a-protocol/technical-documentation/smart-contracts/linea-mainnet-contracts",
          ["route", "access"],
        ),
        sourceRef("Polygon EURO3 token RPC", "https://polygon-rpc.com", ["capacity"]),
        sourceRef("Linea EURO3 token and factory RPC", "https://rpc.linea.build", ["capacity"]),
        sourceRef(
          "Polygon factory and vault verified redemption source",
          "https://sourcify.dev/server/v2/contract/137/0x4760847023fa0833221ae76e01db1e483a5d20e0?fields=sources,abi",
          ["route", "fees", "access"],
        ),
        sourceRef(
          "Linea factory and vault verified redemption source",
          "https://sourcify.dev/server/v2/contract/59144/0x65c6fd9b3a2a892096881e28f07c732ed128893e?fields=sources",
          ["route", "fees", "access"],
        ),
        sourceRef(
          "Linea VaultExtraSettings verified uncapped redemption kickback setter",
          "https://sourcify.dev/server/v2/contract/59144/0xaaac30148e8cfe185d7f04291e95209891db1426?fields=sources",
          ["route", "fees"],
        ),
      ],
      notes: [
        "EURO3 holders can deposit EURO3 into another user's eligible vault and receive its collateral less the redemption fee; the route is gated by the vault health-factor condition rather than being a generic issuer buyback.",
        "The 0.40290081 capacity ratio is the reviewed Polygon snapshot of eligible vault debt against total EURO3 debt, so it is a heuristic current-debt share and an eventual-system bound rather than a fixed liquidity guarantee.",
        "Fee formula source review 2026-10-10T23:35:34Z by Sol curation campaign 2026-10-11 (L63ScrvUSD): Polygon's 1% redemptionRate cap and Linea's 10% redemptionRate cap do not establish one combined-route ceiling. Linea's separate uncapped redemptionKickback increases the oracle-valued principal before the redemption fee is applied. No current parameter, executable quote, all-in cost or fee-free route is inferred from the earlier zero redemptionRate observations.",
        "The reviewed deployments are Polygon and Linea; Base was not present in the official registries checked and is intentionally not implied by this config.",
      ],
    }),
    "jpydf-deltaforesight": defineReviewedCollateralConfig("2026-11-27", {
      outputAssetType: "mixed-collateral",
      outputAssets: ["asset:dusdc", "asset:dwsteth"],
      costModel: documentedVariableFee(
        "Liquity v2 dynamic redemption fee: 50 bps (0.50%) floor plus decaying baseRate (6-hour half-life), capped at 100% (CollateralRegistry.getRedemptionRateWithDecay() read 50 bps at Ethereum block 26504779 on 2026-11-27); redemptions pay out branch dTokens (dUSDC or dwstETH), and in-kind conversion to underlying USDC/wstETH may require a 3-day waiting period when Vault buffer liquidity is exhausted",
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
      notes: [
        "Any Ethereum holder can permissionlessly redeem JPYdf through CollateralRegistry (0x9bd92516f419965da7f3670aca5d070f9721e319) against lowest-rate Troves split proportionally across unbacked branch debt (dUSDC and dwstETH), valued at 1 JPY per JPYdf before fees.",
        "Redemption delivers branch dTokens (dUSDC or dwstETH) atomically; converting dTokens into underlying USDC or wstETH via CollateralVault is immediate only while the Vault liquidity buffer suffices, otherwise burning dTokens into a withdrawal request subject to a 3-day waiting period (at block 26504779, dUSDC buffer held 20,041 USDC vs 601,836 dUSDC supply, with 581,795 USDC principal deployed to Aave V3 and Morpho V2).",
        "Normal redemptions halt automatically if the shared Chainlink JPY/USD feed exceeds its 30-hour staleness threshold, and dToken in-kind exits pause if the branch backing ratio falls below 1.0 or during governance emergency pauses.",
        "supply-full is a documented eventual system bound rather than guaranteed immediate underlying liquidity; live evm-branch-balances telemetry tracks branch collateral mix and current redemption fee bps without publishing executable redemption capacity.",
      ],
    }),
    "bnbusd-sigma-money": defineCollateralConfig({
      reviewedAt: "2026-11-27",
      capacityModel: { kind: "unquantified" },
      routeStatus: "unknown",
      outputAssetType: "mixed-collateral",
      outputAssets: ["asset:bnb", "asset:slisbnb"],
      costModel: fixedFee(
        50,
        "Sigma Money PoolManager.getRedeemFeeRatio() reads 5,000,000 on a 1e9 scale (50 bps / 0.5%), matching published Risk Parameters; gas and SY-clisBNB unwrapping to slisBNB are separate.",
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
      notes: [
        "Modeled 2026-11-27 as Sigma Money's PoolManager.redeem(pool, debts, minColls) rail on BSC, which burns caller bnbUSD and pays WBNB (0xbb4cdb...) from the WBNB long pool or SY-clisBNB (0x8b9856..., unwrappable to slisBNB) from the SY-clisBNB long pool at the oracle max/anchor price minus a 50 bps fee, capped at 20% of each tick per call (maxRedeemRatioPerTick = 200,000,000 / 1e9).",
        "Redemption is conditionally gated by PoolConfiguration.isRedeemAllowed() (below-peg threshold 0.998, which read false at BSC block 136026125 when Curve price was 1.0002). At BSC block 139719167 (2026-12-16T17:12:23Z) both pools' priceOracle() pointed to replacement oracle 0x98d381b4eebc6394274a1f8edbc70a710d9072b7, whose getPrice(), getLiquidatePrice() and getRedeemPrice() returned the Chainlink BNB/USD value 419.25794386; the original BNBPriceOracle contracts still revert expired because Binance Oracle BNB/USD has not updated since 2026-10-14T07:46:07Z, but the pools no longer read them. The replacement oracle's source is not verified on Sourcify, and executable same-notional telemetry has not been observed, so route status remains unknown and capacity unquantified.",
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
