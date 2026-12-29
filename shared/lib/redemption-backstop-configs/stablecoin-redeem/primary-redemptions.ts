import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  type ReviewedRedemptionTerms,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "../shared";
import { REVIEWED_DIRECT_REDEMPTION_AT, REVIEWED_EXIT_CREDIT_AT } from "../review-dates";
import {
  defineStablecoinRedeemConfig,
  defineReviewedStablecoinRedeemConfig,
  erc4626InstantConfig,
} from "./shared";

const REVIEWED_ZCHF_BRIDGE_AT = "2026-05-25";

// Compact semantic projection of the reviewed USDe fee description.
export const USDE_REVIEWED_REDEMPTION_TERMS: ReviewedRedemptionTerms = {
  compactFeeBasis: {
    feeBasis: "Per-asset Ethena redemption fee that changes over time",
    termsClock: "config",
  },
  config: defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdt-tether", "usdc-circle"],
    accessModel: "whitelisted-onchain",
    settlementModel: "immediate",
    capacityModel: {
      kind: "reserve-sync-metadata",
      fallbackRatio: 0.005,
      basis: "hot-buffer",
    },
    costModel: documentedVariableFee(
      "Ethena's public fees API sets redemption fees per output asset and account, and the rates change over time (0 bps for USDC and 20 bps for USDT for the accounts queried on 2026-12-23); the USDe terms pass through gas and execution costs and name no fixed rate",
      "documented-variable",
    ),
    reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
    docs: [
      sourceRefRouteCapacityAccess("Ethena peg arbitrage mechanism", "https://docs.ethena.fi/solution-overview/peg-arbitrage-mechanism"),
      sourceRef("USDe terms and conditions", "https://docs.ethena.fi/resources/usde-terms-and-conditions", [
        "route",
        "fees",
        "access",
      ]),
      sourceRef("Ethena API documentation overview", "https://docs.ethena.fi/api-documentation/overview", ["fees"]),
    ],
  }),
};

export const PRIMARY_REDEMPTION_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "onyc-onre": defineStablecoinRedeemConfig({
    outputAssets: ["usdg-paxos"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "onre-onyc-offer",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdg-paxos"],
    },
    accessModel: "permissionless-onchain",
    holderEligibility: "any-holder",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssetType: "stable-single",
    costModel: {
      ...documentedVariableFee(
        "OnRe charges a 20 bps fee on instant redemptions, with a flat minimum of 5 ONyc on Solana and 1.5 ONyc on Ethereum, plus a liquidity haircut that climbs steeply with the size of the sale. On December 24, 2026 an Ethereum sale of 100,000 ONyc cost 21 bps in total, 1,000,000 ONyc cost 147 bps and 2,000,000 ONyc cost 889 bps.",
        "formula",
      ),
      feeBpsMin: 20,
    },
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("OnRe current redemption and liquidity mechanics", "https://docs.onre.finance/technical-resources/redemptions-and-onchain-liquidity", ["route", "access", "settlement", "fees"]),
        sourceRef("OnRe Ethereum offer contract (verified source)", "https://etherscan.io/address/0xb92ea0ac8a01226cece07f7b4386a2022bb88763#code", ["route", "access", "capacity", "settlement", "fees"]),
      ],
    },
    reviewedAt: "2026-12-24",
    docs: [
      sourceRef("OnRe current redemption and liquidity mechanics", "https://docs.onre.finance/technical-resources/redemptions-and-onchain-liquidity", ["route", "access", "settlement", "fees"]),
      sourceRef("OnRe Ethereum offer contract (verified source)", "https://etherscan.io/address/0xb92ea0ac8a01226cece07f7b4386a2022bb88763#code", ["route", "access", "capacity", "settlement", "fees"]),
    ],
  }),
  "usd3-3jane": erc4626InstantConfig({
    fallback: { basis: "live-direct-telemetry" },
    feeDescription:
      "3Jane documents fee-free USD3 withdrawals; the vault implementation returns USDC at current NAV subject to available strategy liquidity.",
    routeExitCorrelation: "same-protocol-liquidity",
    reviewedAt: "2026-07-13",
    docs: [
      sourceRefFull("3Jane supplier withdrawals", "https://docs.3jane.xyz/architecture/core-money-market/suppliers"),
      sourceRefFull(
        "3Jane USD3 implementation",
        "https://github.com/3jane-protocol/moneymarket-contracts/blob/main/src/usd3/USD3.sol",
      ),
    ],
  }),
  "ousd-origin-protocol": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-full", confidence: "documented-bound" },
    settlementModel: "queued",
    v9RouteReviewTerms: {
      settlementModel: "queued",
      settlementDelaySec: 86400,
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef(
          "Origin Dollar (OUSD): redemptions",
          "https://docs.originprotocol.com/yield-bearing-tokens/origin-dollar-ousd",
          ["route", "settlement"],
        ),
      ],
    },
    costModel: fixedFee(0, "OUSD Vault withdrawals pay USDC 1:1; the verified Vault charges no redemption fee"),
    docs: [
      sourceRefRouteCapacity("Origin Dollar (OUSD)", "https://docs.originprotocol.com/yield-bearing-tokens/origin-dollar-ousd"),
      sourceRef(
        "Verified OUSD Vault implementation",
        "https://etherscan.io/address/0x279dea9abf796d59a8421b578112b6e77ec4e6f1#code",
        ["route", "fees", "settlement"],
      ),
      sourceRefRouteCapacity(
        "Origin pricing and peg management",
        "https://docs.originprotocol.com/security-and-risk/price-oracles",
      ),
    ],
  }),
  "ustb-superstate": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      0,
      "Superstate's smart-contract docs state that for the USTB RedemptionIdle contract fees are set to 0 and only USDC is supported",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRefRouteCapacity("Superstate USTB", "https://superstate.com/assets/ustb"),
      sourceRef("Superstate liquidity API", "https://api.superstate.com/v1/funds/liquidity", ["capacity"]),
      sourceRef("Superstate smart contracts", "https://docs.superstate.com/investors/smart-contracts", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef(
        "Invesco USTB fund page",
        "https://docs.superstate.com/investors/tokenized-funds/available-funds/invesco-ustb",
        ["route", "settlement"],
      ),
      sourceRef("Superstate redemptions", "https://docs.superstate.com/investors/tokenized-funds/redeem", [
        "route",
        "settlement",
      ]),
    ],
  }),
  "thusd-theo": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "immediate",
    executionModel: "deterministic-onchain",
    capacityModel: { kind: "reserve-sync-metadata", basis: "hot-buffer" },
    costModel: fixedFee(10, "Theo caps the redemption fee at 10 bps. The fee in effect at redemption may be lower."),
    reviewedAt: "2026-09-30",
    v9RouteReviewTerms: { minRedeemUsd: 1 },
    docs: [
      sourceRef("Verified ThUSDMinter source and state (Ethereum block 26088429, reviewed 2026-09-30)", "https://eth.blockscout.com/api/v2/smart-contracts/0x2d99ac801dc0edadd53f5688fef2317932e8696e", ["route", "capacity", "settlement", "fees", "access"]),
      sourceRef("Theo mint/redeem contract reference (reviewed 2026-09-30)", "https://docs.theo.xyz/developers/contract-reference/mint-and-redeem.md", ["route", "settlement", "access"]),
      sourceRef("Theo terms (reviewed 2026-09-30)", "https://docs.theo.xyz/legal/terms.md", ["capacity", "settlement", "access"]),
      sourceRef("Theo depositor-signed mint/redeem orders (reviewed 2026-09-30)", "https://docs.theo.xyz/products/thusd/mint-and-redeem.md", ["route", "access"]),
    ],
  }),
  "usde-ethena": USDE_REVIEWED_REDEMPTION_TERMS.config,
  "zchf-frankencoin": defineStablecoinRedeemConfig({
    outputAssets: ["chfau-allunity"],
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.0085 },
    costModel: fixedFee(
      0,
      "Reviewed StablecoinBridge source burns ZCHF and transfers the equivalent CHFAU amount with no fee logic",
    ),
    reviewedAt: REVIEWED_ZCHF_BRIDGE_AT,
    docs: [
      sourceRefRouteCapacityFees(
        "Frankencoin StablecoinBridge (CHFAU)",
        "https://etherscan.io/address/0x3e445ff4dddf0ff8ae7458c9746ed80bd664f6c1",
      ),
      sourceRef("Frankencoin overview", "https://docs.frankencoin.com/", ["route"]),
      sourceRef("AllUnity CHFAU", "https://allunity.com/chfau/", ["capacity"]),
    ],
  }),
  "yousd-yield-optimizer": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    settlementModel: "immediate",
    executionModel: "rules-based-nav",
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.06, basis: "strategy-buffer" },
    costModel: fixedFee(
      0.1,
      "YoVault feeOnWithdraw is 0.001% (0.1 bps) on Base, Ethereum and Arbitrum and stays in the vault because no fee recipient is set; deposit fee is 0. Instant redemptions depend on the available liquidity buffer.",
    ),
    reviewedAt: "2026-04-16",
  }),
};
