import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "../shared";
import { REVIEWED_DIRECT_REDEMPTION_AT, REVIEWED_MAY_BATCH_AT, REVIEWED_YIELD_COVERAGE_WAVE_AT } from "../review-dates";
import {
  defineStablecoinRedeemConfig,
  defineReviewedStablecoinRedeemConfig,
  erc4626InstantConfig,
} from "./shared";

export const PROTOCOL_SWAP_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "bbqusdc-steakhouse": erc4626InstantConfig({
    fallback: { fallbackRatio: 0.05, basis: "strategy-buffer" },
    reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
    feeDescription:
      "Smokehouse USDC uses a MetaMorpho vault; withdrawals redeem to USDC when vault liquidity is available and Morpho vault fees accrue from generated yield rather than a separate withdrawal fee.",
    docs: [
      sourceRefFull(
        "Smokehouse USDC vault",
        "https://app.morpho.org/ethereum/vault/0xbeefff209270748ddd194831b3fa287a5386f5bc/smokehouse-usdc",
      ),
      sourceRefRouteCapacityAccess(
        "Smokehouse launch forum",
        "https://forum.morpho.org/t/introducing-the-smokehouse-product-line-bbqusdc-and-bbqdai/1182",
      ),
      sourceRef(
        "Morpho vault integration",
        "https://legacy.docs.morpho.org/morpho-vaults/tutorials/integrate-vaults/",
        ["route"],
      ),
    ],
  }),
  "wm-m0": defineStablecoinRedeemConfig({
    outputAssets: ["m-m0"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["m-m0"],
    },
    reviewedAt: "2026-12-22",
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    totalScoreCap: 70,
    costModel: fixedFee(
      0,
      "Unwrapping on Ethereum releases the full M principal without a protocol fee. M0 lists no trading fees for these conversions. Gas and rounding of accrued earnings can affect the net amount.",
    ),
    docs: [
      sourceRef(
        "Ethereum WrappedMToken verified implementation: onlySwapFacility and _unwrap",
        "https://eth.blockscout.com/api/v2/smart-contracts/0x6d9db63afccf515f393d5e65be69d38bb3b29d13",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef(
        "M0 SwapFacility liquidity guide: conditional atomic conversions",
        "https://docs.m0.org/build/accessing-liquidity",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef(
        "Verified SwapFacility implementation: M_SWAPPER_ROLE on M conversions",
        "https://sourcify.dev/server/v2/contract/1/0x45bf08d042a8958f01f8e8319b791e4584550da8",
        ["route", "access"],
      ),
      sourceRef("M0 deployment identities", "https://docs.m0.org/resources/addresses/m0-platform", ["route"]),
      sourceRef("M0 Dashboard", "https://dashboard.m0.org/", ["capacity"]),
    ],
  }),
  "ftusd-flying-tulip": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether", "crvusd-curve", "usde-ethena", "usdg-paxos", "ussd-sonic-labs"],
    capacityModel: { kind: "supply-ratio", ratio: 0.1, confidence: "heuristic", basis: "strategy-buffer" },
    costModel: documentedVariableFee(
      "On Ethereum, the contract rounds the collateral fee up, then converts the remaining amount at the current rate and rounds the payout down. The observed fee was 7 bps and can change. Other chains may differ. The value received depends on the collateral price, available funds, gas and any relayer fees.",
      "formula",
    ),
    reviewedAt: "2026-10-09",
    docs: [
      sourceRef("Flying Tulip ftUSD", "https://docs.flyingtulip.com/product-suite/ft-usd/", [
        "route",
        "capacity",
        "fees",
        "settlement",
      ]),
      sourceRef("Flying Tulip official production address book", "https://flyingtulip.com/address-book/flying-tulip-address-book-prod.json", ["route"]),
      sourceRef("Verified Ethereum MintAndRedeem implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x8852B132B72613a16f1E3960978a3d45c0A7c3C6", ["fees"]),
    ],
  }),
  "usdsc-startale": defineStablecoinRedeemConfig({
    outputAssets: ["m-m0"],
    capacityModel: { kind: "reserve-sync-metadata" },
    reviewedAt: "2026-04-16",
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    totalScoreCap: 70,
    costModel: fixedFee(0, "Startale docs describe USDSC as a fee-free 1:1 wrapper around M0's M token on Soneium"),
    docs: [
      sourceRefRouteCapacityFees("Startale USDSC", "https://startale.com/usdsc"),
      sourceRef("M0 Dashboard", "https://dashboard.m0.org/", ["capacity"]),
    ],
  }),
  "apxusd-apyx": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    accessModel: "whitelisted-onchain",
    settlementModel: "queued",
    outputAssetType: "stable-single",
    outputAssets: ["usdc-circle"],
    executionModel: "rules-based-nav",
    reviewedAt: "2026-10-07",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement", "cost"],
      rationale:
        "Preferred-share liquidation settles redemption obligations in USDC, but the docs publish no finite completion SLA or same-notional ceiling on price-reflected spreads and offchain execution expenses.",
      reviewedAt: "2026-10-07",
      docs: [
        sourceRef(
          "Apyx apxUSD redemption output",
          "https://docs.apyx.fi/product-overview/apxusd-overview",
          ["route", "settlement"],
        ),
        sourceRef("Apyx price-reflected redemption expenses (reviewed 2026-10-07)", "https://docs.apyx.fi/apyx-overview/how-apyx-works", ["route", "fees"]),
      ],
    },
    costModel: documentedVariableFee(
      "Apyx docs describe mint and redeem against approved assets for whitelisted participants, with offchain execution spreads and expenses reflected in the price rather than a fixed protocol fee", "documented-variable",
    ),
    docs: [
      sourceRef(
        "Apyx apxUSD redemption output",
        "https://docs.apyx.fi/product-overview/apxusd-overview",
        ["route", "settlement"],
      ),
      sourceRef("How to Buy apxUSD", "https://docs.apyx.fi/app-guide/how-to-buy-apxusd", ["route", "access"]),
      sourceRefRouteCapacityFees("How Apyx Works", "https://docs.apyx.fi/apyx-overview/how-apyx-works"),
      sourceRefRouteCapacity("Peg Stability Model", "https://docs.apyx.fi/solution-overview/peg-stability-model"),
    ],
  }),
  "pusd-polymarket": defineStablecoinRedeemConfig({
    unresolvedOutputAssetKeys: ["asset:polygon:usdc-e", "usdc-circle"],
    unresolvedOutputDisposition: "reviewed-external",
    capacityModel: { kind: "unquantified" },
    routeStatus: "unknown",
    reviewedAt: "2026-12-25",
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef("Polymarket pUSD holder unwrap requirements (reviewed 2026-10-09)", "https://docs.polymarket.com/concepts/pusd", ["route", "access", "settlement"]),
        sourceRef("Verified immutable CollateralOfframp.unwrap source (reviewed 2026-10-09)", "https://polygon.blockscout.com/api/v2/smart-contracts/0x2957922eb93258b93368531d39facca3b4dc5854", ["route", "access", "settlement"]),
      ],
    },
    outputAssetType: "stable-basket",
    costModel: fixedFee(0, "1:1 wrap/unwrap via CollateralOnramp/Offramp; Polymarket documents no unwrap fee"),
    docs: [
      sourceRefRouteCapacityFees("Polymarket pUSD docs", "https://docs.polymarket.com/concepts/pusd"),
      sourceRef("Polymarket withdrawal help", "https://help.polymarket.com/en/articles/13369898-how-to-withdraw", [
        "route",
        "settlement",
      ]),
    ],
  }),
  "susd-solayer": defineReviewedStablecoinRedeemConfig(REVIEWED_MAY_BATCH_AT, {
    capacityModel: { kind: "unquantified" },
    settlementModel: "queued",
    holderEligibility: "unknown",
    outputAssets: ["usdc-circle"],
    executionModel: "rules-based-nav",
    reviewedAt: "2026-12-22",
    costModel: fixedFee(
      0,
      "Post-sunset withdrawals pay the full pro-rata ratio with no protocol fee deducted (verified on chain 2026-12-22); Solana network fee applies",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement"],
      rationale: "Since the 2026-10-23 sunset the holder submits sUSD to the Solayer program and an operator batch pays USDC from the program vault at a fixed 1.147624 USDC per raw token, typically at the next business-day run. The payout is queued, not atomic. Geographic eligibility restrictions apply. No live capacity read or completed-payout maximum is configured.",
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef("Solayer sUSD withdrawal RFQ process (reviewed 2026-10-14; undated primary page)", "https://docs.solayer.org/susd/decentralized-rfq-protocol/process", ["route", "capacity", "settlement"]),
        sourceRef("Solayer sUSD eligibility and risks (reviewed 2026-10-14; undated primary page)", "https://docs.solayer.org/susd/protocol-info/eligibility%26risks", ["access"]),
      ],
    },
    docs: [
      sourceRef("Solayer sUSD RFQ process", "https://docs.solayer.org/susd/decentralized-rfq-protocol/process", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef("Solayer sUSD eligibility", "https://docs.solayer.org/susd/protocol-info/eligibility%26risks", [
        "access",
      ]),
    ],
  }),
  "xdai-gnosis": defineReviewedStablecoinRedeemConfig(REVIEWED_MAY_BATCH_AT, {
    outputAssetType: "stable-basket",
    outputAssets: ["dai-makerdao", "usds-sky"],
    settlementModel: "immediate",
    costModel: fixedFee(
      0,
      "On 2026-10-03, the native xDAI bridge charged no fee and paid the full amount in USDS or DAI on Ethereum. The 0.1% fee on the separate OmniBridge does not apply. Network gas is extra and bridge validators can take time to process the transfer.",
    ),
    docs: [
      sourceRef("Gnosis xDAI bridge", "https://docs.gnosischain.com/bridges/About%20Token%20Bridges/xdai-bridge", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "xDAI Home Bridge implementation verified source (reviewed 2026-10-03)",
        "https://gnosis.blockscout.com/address/0xe6998b0c03d3cb9ee8c04f266e573c7fa8782846?tab=contract",
        ["fees"],
      ),
      sourceRef(
        "xDAI Foreign Bridge implementation verified source (reviewed 2026-10-03)",
        "https://eth.blockscout.com/address/0x257bdd093cab1bd39ebf837dcb60f33d031d7d49?tab=contract",
        ["fees"],
      ),
    ],
  }),
};
