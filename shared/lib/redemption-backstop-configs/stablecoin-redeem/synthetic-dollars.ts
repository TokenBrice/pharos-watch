import {
  fixedFee,
  type RedemptionBackstopConfig,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  undisclosedReviewedFee,
} from "../shared";
import { REVIEWED_DIRECT_REDEMPTION_AT, REVIEWED_EXIT_CREDIT_AT } from "../review-dates";
import { defineStablecoinRedeemConfig, defineReviewedStablecoinRedeemConfig } from "./shared";

const REVIEWED_NOON_USN_TERMS_AT = "2026-09-22";

export const SYNTHETIC_DOLLAR_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "usdf-astherus": defineStablecoinRedeemConfig({
    outputAssets: ["usdt-tether"],
    capacityModel: { kind: "unquantified" },
    settlementModel: "days",
    executionModel: "rules-based-nav",
    costModel: fixedFee(
      10,
      "Aster FAQ states Aster USDF redemption charges 0.1%; PancakeSwap swap fees apply separately",
    ),
    reviewedAt: "2026-05-14",
    docs: [
      sourceRefFull("Aster USDF FAQ", "https://docs.asterdex.com/usdf-stablecoin/overview/faqs"),
      sourceRef("Aster USDF page", "https://www.asterdex.com/en/usdf", ["route"]),
    ],
  }),
  "yusd-aegis": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdt-tether", "usdc-circle", "dai-makerdao"],
    accessModel: "whitelisted-onchain",
    settlementModel: "queued",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The native AegisMinting route records a pending redemption request, followed by a separate funds-manager approval and collateral payout. Atomic approval/payout does not establish a request-to-receipt settlement maximum.",
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef(
          "Ethereum AegisMinting verified source: requestRedeem and approveRedeemRequest",
          "https://sourcify.dev/server/v2/contract/1/0xc4df68e592245ca5202fe8b7c438d2b799820fc2?fields=sources",
          ["route", "settlement"],
        ),
      ],
    },
    capacityModel: { kind: "supply-ratio", ratio: 0.15, confidence: "heuristic" },
    costModel: fixedFee(
      10,
      "Aegis publishes a 10 bps redemption fee, matching AegisMinting redeemFeeBP on Ethereum and BNB Chain and paid in YUSD to the insurance fund address; the admin can change it. The payout is the lower of the signed amount and the Chainlink value, and on Ethereum also of the Aegis oracle value",
    ),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Aegis YUSD strategy and fees", "https://aegis.im/strategies/yusd", ["fees", "access", "settlement"]),
      sourceRefRouteCapacityAccess("Aegis liquidity", "https://docs.aegis.im/overview/liquidity"),
      sourceRef("Aegis FAQ", "https://docs.aegis.im/aegis-faq/how-can-i-get-my-earned-yusd", ["route"]),
      sourceRef("Aegis Accountable dashboard", "https://aegis.accountable.capital/", ["capacity"]),
      sourceRef(
        "Ethereum AegisMinting verified source: pending request, funds-manager approval and configurable redemption fee",
        "https://sourcify.dev/server/v2/contract/1/0xc4df68e592245ca5202fe8b7c438d2b799820fc2?fields=sources",
        ["route", "access", "fees", "settlement"],
      ),
    ],
  }),
  "usn-noon": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    accessModel: "whitelisted-onchain",
    settlementModel: "days",
    executionModel: "rules-based-nav",
    capacityModel: { kind: "supply-ratio", ratio: 0.15, dailyLimitUsd: 5_000_000, confidence: "heuristic" },
    costModel: undisclosedReviewedFee(
      "Noon's current Mint & Redeem and Fees pages publish zero protocol fees, excluding gas. Binding USN Terms of Service Sections 2 and 6 still allow applicable swap fees, and Section 7 permits fee increases with fourteen days' publication notice; a complete all-in redemption cost ceiling is not established.",
    ),
    reviewedAt: REVIEWED_NOON_USN_TERMS_AT,
    v9RouteReviewTerms: {
      settlementModel: "days",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The five-business-day processing commitment is not a seven-calendar-day maximum to completed USN redemption payout; completion, exceptions and calendar remain unproven.",
      reviewedAt: REVIEWED_NOON_USN_TERMS_AT,
      docs: [
        sourceRef(
          "Noon USN Terms of Service",
          "https://docs.noon.capital/7.-terms-and-policies/asset-terms-usn-terms-of-service.md",
          ["route", "settlement"],
        ),
      ],
    },
    docs: [
      sourceRefRouteCapacity(
        "Noon USN documentation",
        "https://docs.noon.capital/3.-the-yield-engine/return-generation.md",
      ),
      sourceRef("Noon smart contract audits", "https://docs.noon.capital/5.-the-security-framework/smart-contract-security-and-audits.md", [
        "route",
        "access",
      ]),
      sourceRef("Noon Accountable dashboard", "https://noon.accountable.capital/", ["capacity"]),
      sourceRef(
        "Noon USN Terms of Service",
        "https://docs.noon.capital/7.-terms-and-policies/asset-terms-usn-terms-of-service.md",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef(
        "Noon fees and other charges",
        "https://docs.noon.capital/2.-usdusn-and-usdsusn/fees.md",
        ["fees"],
      ),
      sourceRef("Noon liquidity", "https://docs.noon.capital/2.-usdusn-and-usdsusn/liquidity.md", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef("Noon mint and redeem", "https://docs.noon.capital/2.-usdusn-and-usdsusn/mint-and-redeem.md", [
        "route",
        "access",
        "capacity",
        "fees",
        "settlement",
      ]),
    ],
  }),
  "aid-gaib": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    accessModel: "permissionless-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-ratio", ratio: 0.0035, confidence: "documented-bound" },
    costModel: fixedFee(
      10,
      "GAIB docs currently show a 10 bps sell fee in the dApp, confirmed by the deployed redeemer's redemptionFeeBps() reading 10 on-chain; the minter and redeemer contracts carry no holder allowlist, although GAIB's AID page describes direct minting and redemption as reserved for whitelisted users and partners",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRef(
        "GAIB AID acquisition and redemption guide",
        "https://docs.gaib.ai/products/gaib-products/how-to-get-aid-said",
        ["route", "capacity", "access", "fees"],
      ),
      sourceRefRouteCapacity("GAIB economy", "https://docs.gaib.ai/gaib-overview/gaib-economy"),
    ],
  }),
  "usx-solstice": defineReviewedStablecoinRedeemConfig("2026-10-07", {
    outputAssets: ["usdc-circle"],
    accessModel: "whitelisted-onchain",
    costModel: undisclosedReviewedFee(
      "KYC'd institutional partners mint USX with USDC, USDG or USDT; on-chain redemptions are paid in USDC, although Solstice docs name USDG as the primary output. The current no-spread statement does not disclose a numeric redemption fee schedule",
    ),
    docs: [
      sourceRef("Solstice current USX institutional redemption terms (reviewed 2026-10-07)", "https://docs.solstice.finance/solstice-for-users/usx", ["route", "access", "fees", "settlement"]),
    ],
  }),
};
