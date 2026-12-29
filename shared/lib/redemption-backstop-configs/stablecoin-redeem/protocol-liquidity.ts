import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
} from "../shared";
import { REVIEWED_DIRECT_REDEMPTION_AT } from "../review-dates";
import { defineStablecoinRedeemConfig, defineReviewedStablecoinRedeemConfig } from "./shared";

const NEXUS_POOL_DOCS = [
  sourceRefFull("Synapse SwapFlashLoan, SwapUtils and LPToken implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x5a5fff6f753d7c11a56a52fe47a177a87e431655"),
  sourceRef("Ethereum NexusPool clone", "https://etherscan.io/address/0x1116898dda4015ed8ddefb84b6e8bc24528af2d8#code", ["route"]),
  sourceRef("Pinned Ethereum LP burn simulation", "https://api-ethereum-mainnet.n.dwellir.com", ["route", "capacity", "fees", "settlement"]),
];

export const PROTOCOL_LIQUIDITY_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "usd0-usual": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    capacityModel: { kind: "supply-ratio", ratio: 0.054, confidence: "documented-bound" },
    outputAssets: ["asset:usyc", "asset:m", "asset:ustbl"],
    outputAssetType: "mixed-collateral",
    costModel: fixedFee(
      5,
      "The Ethereum contract charged 5 bps on 2026-10-03. Earlier figures of zero and 10 bps are outdated. Governance can change the rate. Network gas is extra.",
    ),
    docs: [
      sourceRef(
        "Usual USD0 mint and redeem",
        "https://docs.usual.money/usual-products/usd0-stablecoin/usd0/flow-and-architecture",
        ["route", "capacity", "access", "settlement"],
      ),
      sourceRef(
        "Usual USD0 DaoCollateral",
        "https://tech.usual.money/smart-contracts/protocol-contracts/usd0/usd0-daocollateral",
        ["route", "fees"],
      ),
      sourceRef(
        "Usual contract deployments (reviewed 2026-10-03)",
        "https://tech.usual.money/smart-contracts/contract-deployments",
        ["route", "fees"],
      ),
      sourceRef(
        "USD0 DaoCollateral contract (reviewed 2026-10-03)",
        "https://eth.blockscout.com/address/0xde6e1F680C4816446C8D515989E2358636A38b04?tab=contract",
        ["fees"],
      ),
    ],
  }),
  "usdai-usd-ai": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    capacityModel: { kind: "reserve-sync-metadata" },
    reviewedAt: "2026-10-20",
    outputAssets: ["pyusd-paypal"],
    accessModel: "permissionless-onchain",
    holderEligibility: "any-holder",
    costModel: fixedFee(
      0,
      "USDai v1.7 withdrawals pay PYUSD without an issuer fee or market maker deduction. Rounding, gas, bridging and any fees for redeeming PYUSD can affect the net payout.",
    ),
    docs: [
      sourceRefRouteCapacity("USD.AI buy / stake", "https://docs.usd.ai/app-guide/depositor/buy-stake.md"),
      sourceRef("USD.AI app buy flow", "https://app.usd.ai/buy", ["route"]),
      sourceRef("USD.AI October 1 permissionless mint/redeem correction (retrieved 2026-10-20)", "https://usd.ai/blog/usdai-mint-redeem-upgrade", [
        "route",
        "fees",
        "access",
      ]),
      sourceRef(
        "Canonical USDai v1.7 withdraw/access/fee source; implementation pinned at Arbitrum block 516733430 on 2026-10-20",
        "https://arbitrum.blockscout.com/api/v2/smart-contracts/0xe6ee2cd3e4f2b3844689aa1be176e4dff744a6f9",
        ["route", "fees", "access", "settlement"],
      ),
    ],
  }),
  "nusd-nexus": defineStablecoinRedeemConfig({
    reviewedAt: "2026-12-25",
    holderEligibility: "any-holder",
    outputAssets: ["usdc-circle"],
    routeExitCorrelation: "same-stablecoin-pool-backing",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle"] },
    costModel: documentedVariableFee(
      "The amount of USDC received depends on the number of shares redeemed, pool balances, the pool's pricing curve and the swap fee. Pharos checks how much can be withdrawn on Ethereum at a cost below 200 bps. Approval and withdrawal gas are extra.",
      "formula",
    ),
    docs: NEXUS_POOL_DOCS,
    v9RouteReviewTerms: {
      reviewedAt: "2026-12-18",
      settlementModel: "atomic",
      settlementDelaySec: 0,
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "cost"],
      rationale: "An Ethereum LP holder can approve NexusPool and burn nUSD via removeLiquidityOneToken with USDC index 1, a minimum payout and deadline. Live reserve telemetry observes the largest executable single-token USDC quote within cost bounds; gas and bridged-supply return hops remain separate.",
      docs: NEXUS_POOL_DOCS,
    },
  }),
  "frxusd-frax": defineReviewedStablecoinRedeemConfig("2026-12-18", {
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle"] },
    costModel: documentedVariableFee(
      "The Ethereum USDC custodian charged no redemption fee on 2026-12-23. The owner can set any rate below 100%. The contract rounds down the converted amount and fee. Gas is extra.",
      "formula",
    ),
    docs: [
      sourceRef("Pinned frxUSD USDC custodian simulation", "https://api-ethereum-mainnet.n.dwellir.com", ["route", "capacity", "fees"]),
      sourceRefRouteCapacity("frxUSD mint and redeem overview", "https://docs.frax.com/frxusd/mint-and-redeem-overview"),
      sourceRef("frxUSD USDC quickstart", "https://docs.frax.com/frxusd/mint-and-redeem-quickstarts/usdc", ["route"]),
      sourceRefRouteCapacity("FraxNetDeposit contract", "https://docs.frax.com/fraxnet/contracts/fraxnetDeposit"),
      sourceRef(
        "frxUSD USDC custodian fee bound (verified 2026-03-01; pinned review 2026-10-07)",
        "https://eth.blockscout.com/api/v2/smart-contracts/0x0a2d27a86a2ea07bcc34e457c65aeca7631c0f10",
        ["route", "fees"],
      ),
    ],
  }),
  "reusd-re-protocol": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "verified-customer",
    settlementModel: "atomic",
    executionModel: "rules-based-nav",
    outputAssets: ["susde-ethena"],
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["susde-ethena"] },
    reviewedAt: "2026-12-24",
    costModel: documentedVariableFee(
      "The Ethereum contract deducts its current fee from the sUSDe payout: 25 bps, raised from 6 bps on December 21, 2026. Issuer documentation still states 6 bps. A role holder can change the fee up to 10%. Gas is separate.",
      "formula",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("Re instant redemption contract on Ethereum (verified source)", "https://etherscan.io/address/0xa31deebb3680a3007120e74bcbdf4df36f042a40#code", ["route", "access", "capacity", "fees", "settlement"]),
        sourceRef("Re Protocol redemptions guide", "https://docs.re.xyz/minting-and-redemptions/redemptions", ["route", "access", "capacity"]),
      ],
    },
    docs: [
      sourceRef("Re instant redemption contract on Ethereum (verified source)", "https://etherscan.io/address/0xa31deebb3680a3007120e74bcbdf4df36f042a40#code", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Re Protocol contract addresses", "https://docs.re.xyz/protocol/smart-contract-addresses", ["route"]),
      sourceRef("Re Protocol redemptions guide", "https://docs.re.xyz/minting-and-redemptions/redemptions", ["route", "access", "capacity"]),
      sourceRefFull("Re Protocol about reUSD", "https://docs.re.xyz/products/about-reusd"),
    ],
  }),
  "mf-one-midas": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "midas-mfone-instant",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    reviewedAt: "2026-12-24",
    costModel: documentedVariableFee(
      "On December 24, 2026 the Ethereum vault charged a 1% fee on instant redemption and priced mF-ONE at its published NAV. Midas can change the fee.",
      "formula",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("Midas mF-ONE redemption vault (verified source)", "https://etherscan.io/address/0x2118d1d95f82b0778c9335eafb3a65838c4d8067#code", ["route", "access", "capacity", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRefFull("Midas mF-ONE", "https://midas.app/mfone"),
      sourceRef("Midas mF-ONE redemption vault (verified source)", "https://etherscan.io/address/0x2118d1d95f82b0778c9335eafb3a65838c4d8067#code", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Midas contracts deployment registry", "https://github.com/midas-apps/contracts/blob/main/config/constants/addresses.ts", ["route"]),
      sourceRef("Midas Open Liquidity Architecture", "https://docs.midas.app/liquidity-and-composability/open-liquidity-architecture", ["route", "fees"]),
    ],
  }),
  "usdh-hermetica": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "hermetica-usdh-reserve",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    reviewedAt: "2026-12-24",
    costModel: documentedVariableFee(
      "On December 24, 2026 the Stacks contract charged no redemption fee and applied no price adjustment to the approved wallets. Hermetica can set an adjustment of up to 10% per wallet, and a fee that is a share of that adjustment, not of the amount redeemed. The Stacks network fee is separate.",
      "formula",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("Hermetica redemption contract on Stacks", "https://api.hiro.so/v2/contracts/source/SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG/minting-auto-v1-2", ["route", "access", "capacity", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("Hermetica redemption contract on Stacks", "https://api.hiro.so/v2/contracts/source/SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG/minting-auto-v1-2", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Hermetica redemption fee and wallet approvals on Stacks", "https://api.hiro.so/v2/contracts/source/SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG/minting-auto-state-v1", ["access", "fees"]),
      sourceRef("Hermetica approved-participant stablecoin redemptions", "https://docs.hermetica.fi/usdh/how-it-works/mint", ["route", "access"]),
      sourceRef("Hermetica fee discretion, Terms of Service section 8.2", "https://docs.hermetica.fi/resources/legal/terms-of-service.md", ["fees"]),
    ],
  }),
  "jupusd-jupiter": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      fallbackRatio: 0.04,
      confidence: "documented-bound",
      basis: "hot-buffer",
    },
    costModel: fixedFee(
      4,
      "Jupiter's JupUSD fee FAQ states the JupUSD program applies a 0.04% fee to mint and redeem transactions.",
    ),
    reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
    docs: [
      sourceRefRouteCapacity("JupUSD homepage", "https://jupusd.money/"),
      sourceRef("Offside Labs JupUSD audit", "https://jupusd.money/homepage/audits/offsidelabs.pdf", [
        "route",
        "capacity",
        "access",
        "fees",
      ]),
      sourceRef(
        "JupUSD fees FAQ",
        "https://jupiverse.zendesk.com/hc/en-us/articles/24441752163740-What-fees-apply-to-JupUSD",
        ["fees"],
      ),
    ],
  }),
};
