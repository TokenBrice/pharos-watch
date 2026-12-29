import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "../shared";
import { REVIEWED_EXIT_CREDIT_AT, REVIEWED_STABLECOIN_AUDIT_AT } from "../review-dates";
import {
  defineStablecoinRedeemConfig,
  defineReviewedStablecoinRedeemConfig,
  erc4626InstantConfig,
} from "./shared";

const REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT = "2026-07-19";

export const YIELD_STRATEGY_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "nusd-neutrl": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "unquantified" },
    accessModel: "permissionless-onchain",
    holderEligibility: "issuer-discretionary",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    reviewedAt: "2026-10-02",
    costModel: fixedFee(
      4900,
      "The September 17 Neutrl redemption programme pays 0.51 USDC per NUSD, a 49% discount to the $1 target rather than a separate transaction fee. This rate was confirmed on Ethereum on 2026-10-02.",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity"],
      rationale:
        "The programme's USDC payout and fixed rate are verified, but no raw programme capacity bound is established. Its measured 4,900 bps cost yields zero executable capacity within the policy request budget; this is not a zero-reserve claim. The frontend agreement makes funding and issuer-imposed caps discretionary, so raw capacity remains unknown and cannot grant route credit.",
      reviewedAt: "2026-10-02",
      docs: [
        sourceRef(
          "Neutrl redemption programme agreement, Sections III(D) and VI",
          "https://redeem.neutrl.finance/",
          ["route", "access"],
        ),
      ],
    },
    docs: [
      sourceRef(
        "Neutrl September 17 fixed-rate USDC redemption programme announcement",
        "https://x.com/Neutrl/status/2100614848241414280",
        ["route", "fees", "access"],
      ),
      sourceRef(
        "Neutrl NusdRedemption verified contract; pinned Ethereum block 26105308",
        "https://eth.blockscout.com/address/0xb3f07d3392102fc23264a78e2a1a8b6421123828?tab=contract",
        ["route", "fees", "settlement", "access"],
      ),
      sourceRef(
        "Neutrl redemption frontend and holder release agreement",
        "https://redeem.neutrl.finance/",
        ["route", "fees", "settlement", "access"],
      ),
    ],
  }),
  "yusd-yieldfi": {
    ...erc4626InstantConfig({
      fallback: { fallbackRatio: 0.1, confidence: "documented-bound", basis: "strategy-buffer" },
      reviewedAt: "2026-10-02",
      settlementModel: "queued",
      feeDescription:
        "YieldFi yUSD token terms list no redemption fee other than network gas; requests still settle after the documented cooldown/keeper process.",
      docs: [
        sourceRef("YieldFi v2 yUSD pause banner observed 2026-10-02", "https://v2.yield.fi/yusd", ["route"]),
        sourceRef("YieldFi current yUSD page source: product-specific redemption pause", "https://v2.yield.fi/_next/static/chunks/app/(v2)/yusd/page-b0ef0075975349ae.js", ["route", "access"]),
        sourceRefRouteCapacityFees("YieldFi yUSD token terms", "https://docs.yield.fi/legal-documents/token-terms/yusd"),
        sourceRef(
          "YieldFi smart contract interaction",
          "https://docs.yield.fi/technical-docs/smart-contract-interaction",
          ["route", "capacity", "access", "settlement"],
        ),
        sourceRef("YieldFi fees", "https://docs.yield.fi/fees", ["fees"]),
      ],
    }),
    routeStatus: "suspended",
    routeSuspension: {
      routeId: "redemption:yusd-yieldfi:stablecoin-redeem",
      channel: "YieldFi ordinary yUSD native mint and queued redemption facility",
      suspendedAt: "2026-02-02",
      reviewedAt: "2026-10-11",
      reviewer: "Sol curation campaign 2026-10-11 (G43SYUSD)",
      reason:
        "The current issuer-served yUSD page source unconditionally renders the quoted pause notice for the yusd/vyusd product selection. The issuer's legacy V2 directory binds Ethereum yUSD to the tracked 0x19ebd191f7a24ece672ba13a302212b5ef7f35cb deployment. The Ethereum vault was paused on 2026-02-02 at block 24366647 (transaction 0x31db024a3222b213c524a8f90015b37106d14b1d4f827a0ba4920992efbd23d6). This review withdraws only the configured ordinary yUSD redemption facility; it does not establish zero total exit capacity, loss severity, bridge-controller incidents or the state of independent DEX/contract-only alternatives. Generic T+2 token terms do not demonstrate restoration of this product-specific suspended channel.",
      sources: [
        {
          url: "https://v2.yield.fi/_next/static/chunks/app/(v2)/yusd/page-b0ef0075975349ae.js",
          quote: "Mint and Redeem operations for yUSD and vyUSD are paused until we seek remediation from SAGA as per the contractual agreement with them.",
        },
        {
          url: "https://docs.yield.fi/resources/legacy-smart-contract-addresses.md",
          quote: "0x19Ebd191f7A24ECE672ba13A302212b5eF7F35cb",
        },
      ],
    },
  },
  "said-gaib": erc4626InstantConfig({
    outputAssets: ["aid-gaib"],
    reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT,
    settlementModel: "queued",
    outputAssetType: "stable-single",
    feeDescription:
      "sAID queues loss-adjusted AID claims through a liquidity-dependent FIFO path; the verified implementation exposes no separate unstaking-fee deduction",
    docs: [
      sourceRefFull("GAIB sAID docs", "https://docs.gaib.ai/products/gaib-products/staked-ai-dollar-said"),
      sourceRef("GAIB AID docs", "https://docs.gaib.ai/products/gaib-products/ai-dollar-aid", ["route", "access"]),
      sourceRef("Exact sAID queue implementation, retrieved 2026-10-20", "https://eth.blockscout.com/api/v2/smart-contracts/0xe2986b3e5b3e77896ae0509f6740d1106273374d", ["route", "capacity", "settlement"]),
    ],
  }),
  "zys-zephyr-protocol": defineReviewedStablecoinRedeemConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    outputAssets: ["zsd-zephyr-protocol"],
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    costModel: fixedFee(
      10,
      "Zephyr's consensus RingCT verification deducts a fixed 0.1% conversion fee from the yield price on every REDEEM_YIELD conversion",
    ),
    docs: [
      sourceRefRouteCapacityAccess("Zephyr integration documentation", "https://zephyrprotocol.com/documentation"),
      sourceRef(
        "Zephyr RingCT conversion-fee source (pinned)",
        "https://github.com/ZephyrProtocol/zephyr/blob/67c5f53b878fef41fb5e74c4382d5b7a2f37fd8a/src/ringct/rctSigs.cpp",
        ["fees"],
      ),
      sourceRef("Zephyr conversions dashboard", "https://zephyrprotocol.com/network/conversions", [
        "route",
        "fees",
        "settlement",
      ]),
      sourceRef("Zephyr emission and yield reserve", "https://zephyrprotocol.com/network/emission", ["capacity"]),
    ],
  }),
  "aa-falconx-mev-capital": defineReviewedStablecoinRedeemConfig("2026-12-22", {
    outputAssets: ["usdc-circle"],
    accessModel: "whitelisted-onchain",
    settlementModel: "days",
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    costModel: fixedFee(
      0,
      "Pareto's FalconX vault charges no separate redemption fee on a normal withdrawal; the request deducts the vault's running fees for the waiting cycle (0.2% annual management fee and 0% performance fee at the December 2026 read), which the vault owner can change",
    ),
    docs: [
      sourceRefFull("Pareto live credit vaults", "https://docs.pareto.credit/product/credit-vaults/live-vaults"),
      sourceRefRouteCapacityAccess(
        "Pareto credit vault addresses",
        "https://docs.pareto.credit/developers/addresses/product/credit-vaults",
      ),
      sourceRef("Pareto credit vault fees", "https://docs.pareto.credit/product/credit-vaults/fees", ["fees"]),
    ],
  }),
  "autousd-auto-finance": erc4626InstantConfig({
    fallback: { fallbackRatio: 0.05, basis: "strategy-buffer" },
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription:
      "Auto Finance autopools redeem/withdraw burns autoUSD shares for USDC without a separate exit-fee deduction; streaming and periodic fees are NAV/accounting fees",
    docs: [
      sourceRefFull("Auto Finance autopools overview", "https://docs.auto.finance/auto-pools-protocol/autopools-tl-dr.md"),
      sourceRef(
        "Auto Finance protocol mechanics",
        "https://docs.auto.finance/auto-pools-protocol/protocol-mechanics.md",
        ["route", "capacity", "access", "settlement"],
      ),
      sourceRefRouteCapacityAccess(
        "Auto Finance contract addresses",
        "https://docs.auto.finance/developer-docs/contracts-overview/contract-addresses",
      ),
    ],
  }),
  "eearn-ember": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
    executionModel: "rules-based-nav",
    v9RouteReviewTerms: { settlementModel: "queued" },
    costModel: documentedVariableFee(
      "The administrator sets the withdrawal fee and can change it. The vault's share conversion preview does not show this charge.",
      "formula",
    ),
    reviewedAt: "2026-10-07",
    docs: [
      sourceRef("Ember Earn", "https://trade.bluefin.io/ember/eEARN", ["route", "access"]),
      sourceRef(
        "Ethereum eEARN request-based vault",
        "https://etherscan.io/address/0x9be9294722f8aad37b11a9792be2c782182cafa2#code",
        ["route", "access", "settlement"],
      ),
      sourceRef("Ember withdrawal validator (fee reviewed at Ethereum block 26142848 on 2026-10-07)", "https://etherscan.io/address/0x4c735b0989f1a7464991bcca9f0e8c661ba54465#readProxyContract", ["route", "fees"]),
    ],
  }),
  "scusd-rings": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-ratio", ratio: 0.93, confidence: "documented-bound", basis: "hot-buffer" },
    costModel: fixedFee(0, "Direct Teller redemption pays the Accountant exchange rate with no redemption fee or cooldown"),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("LayerZeroTeller on Ethereum (bulkWithdraw)", "https://etherscan.io/address/0x358cfacf00d0b4634849821bb3d1965b472c776a#code", ["route", "access", "fees", "settlement"]),
      sourceRef("scUSD BoringVault on Ethereum", "https://etherscan.io/address/0xd3dce716f3ef535c5ff8d041c1a41c3bd89b97ae", ["capacity"]),
      sourceRef("scUSD BoringVault on Sonic", "https://sonicscan.org/address/0xd3dce716f3ef535c5ff8d041c1a41c3bd89b97ae", ["capacity"]),
    ],
  }),
};
