import { defineConfigFamily } from "../factory";
import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
} from "../shared";
import { defineStablecoinRedeemConfig, defineReviewedStablecoinRedeemConfig } from "./shared";

export const CROSS_CHAIN_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "usdu-unitas": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    settlementModel: "same-day",
    executionModel: "rules-based-nav",
    outputAssets: ["usdt-tether"],
    capacityModel: { kind: "unquantified" },
    costModel: {
      ...documentedVariableFee(
        "Unitas docs list 0 to 0.5% for collateral redemption depending on chain and campaign; the payout amount is set in each signed order, and a sampled December 2026 redemption paid 1:1",
        "documented-variable",
      ),
      feeBpsMin: 0,
      feeBpsMax: 50,
    },
    reviewedAt: "2026-12-22",
    docs: [
      sourceRefRouteCapacityAccess("Unitas minting USDu", "https://docs.unitas.so/solution-design/minting-usdu"),
      sourceRef("Unitas overview", "https://docs.unitas.so/", ["route", "fees"]),
      sourceRef("Unitas off-exchange settlement", "https://docs.unitas.so/off-exchange-settlement", ["settlement"]),
      sourceRef("Unitas terms of service", "https://docs.unitas.so/resources/terms-of-service", ["route"]),
      sourceRefRouteCapacity("Unitas delta-neutral stability", "https://docs.unitas.so/solution-overview/delta-neutral-stability"),
    ],
  }),
  "trusd-tori": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "issuer-discretionary",
    outputAssetType: "stable-single",
    unresolvedOutputAssetKeys: ["usdc-circle", "usdt-tether", "ausd-agora"],
    unresolvedOutputDisposition: "reviewed-external",
    capacityModel: { kind: "unquantified" },
    executionModel: "rules-based-nav",
    costModel: fixedFee(10, "Tori documents a 0.1% fee on direct trUSD minting and redemption"),
    routeExitCorrelation: "same-protocol-liquidity",
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Institutional access and direct mint/redeem", "https://docs.tori.finance/resources/institutional", [
        "route",
        "access",
        "fees",
      ]),
      sourceRef("trUSD product", "https://docs.tori.finance/products/trusd", ["route", "access", "fees"]),
      sourceRef("trUSD FAQ", "https://docs.tori.finance/faq/trusd", ["route", "access", "fees", "settlement"]),
      sourceRef("Official contracts", "https://docs.tori.finance/resources/contracts", ["route", "access"]),
      sourceRef("Risk disclosures", "https://docs.tori.finance/resources/risks", ["capacity", "route"]),
    ],
  }),
  "jpyt-dephaser": defineReviewedStablecoinRedeemConfig("2026-10-10", {
    outputAssetType: "stable-basket",
    outputAssets: ["usdt-tether", "usdc-circle"],
    settlementModel: "days",
    executionModel: "rules-based-nav",
    costModel: fixedFee(
      0,
      "The Optimism and Base contracts charge a fee only on deposits. Withdrawal proceeds depend on rounding and the average locked exchange rate relative to the current JPY/USD rate. Gas is extra. Both contracts can be upgraded.",
    ),
    routeStatus: "open",
    routeExitCorrelation: "same-protocol-liquidity",
    docs: [
      sourceRef("DePhaser overview", "https://docs.dephaser.com/", ["route", "access"]),
      sourceRef("DePhaser money flow", "https://docs.dephaser.com/how-it-works/money-flow/", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef("DePhaser reliable yen stablecoin", "https://docs.dephaser.com/how-it-works/reliable-yen-stablecoin", [
        "route",
      ]),
      sourceRef("DePhaser Terms of Service", "https://docs.dephaser.com/policy/terms-of-service", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef("DePhaser DEX and redemption timing", "https://docs.dephaser.com/how-it-works/dex", ["settlement"]),
      sourceRef("DePhaser contracts repository", "https://github.com/0xDephaser/contracts", [
        "route",
        "access",
        "fees",
        "settlement",
      ]),
      sourceRef("Optimism public RPC", "https://optimism-rpc.publicnode.com", ["capacity", "route"]),
      sourceRef("Base public RPC", "https://base-rpc.publicnode.com", ["capacity", "route"]),
      sourceRef("Verified Optimism UsdtDepositManager withdrawal implementation", "https://optimism.blockscout.com/api/v2/smart-contracts/0xb46aaeeb63aa3c41728f348e06d8c4db7c5ee9f5", ["route", "fees"]),
      sourceRef("Verified Base UsdcDepositManager withdrawal implementation", "https://base.blockscout.com/api/v2/smart-contracts/0xf3b4eaaa9660143712fa3b3ebf5f460e3e8ea2cb", ["route", "fees"]),
      sourceRef("Pinned Optimism manager implementation binding", "https://api-optimism-mainnet-archive.n.dwellir.com", ["route", "fees"]),
      sourceRef("Pinned Base manager implementation binding", "https://api-base-mainnet-archive.n.dwellir.com", ["route", "fees"]),
      sourceRef("DePhaser two-step redemption instructions", "https://docs.dephaser.com/operation/redeem-usdt-usdc.md", ["route", "settlement"]),
    ],
  }),
  "suiusde-sui": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-ratio", ratio: 0.0146, confidence: "heuristic", basis: "strategy-buffer" },
    costModel: {
      ...documentedVariableFee(
        "The USDC redemption fee is currently 10 bps (0.10%) for all approved accounts. The contract caps the fee at 100 bps (1.00%).",
        "documented-variable",
      ),
      feeBpsMin: 0,
      feeBpsMax: 100,
    },
    v9RouteCostTerms: {
      feeBpsMin: 0,
      feeBpsMax: 100,
      publishedFeeSchedule: {
        reviewedAt: "2026-11-23",
        reviewer: "Pharos 2026-11-23 night run (EXIT lane, exit-0)",
        docs: [
          sourceRef(
            "suiUSDe Sui mainnet package 0xb81bd7d3d18ed48c31286ac66c2dc7f301a8b57227130de0dbddd5f7aa3a0ccc (constants::max_fee_bps and collateral_fee::validate) and Treasury/CollateralConfig at checkpoint 348506669",
            "https://graphql.mainnet.sui.io/graphql",
            ["route", "fees", "capacity"],
          ),
          sourceRef(
            "suiUSDe SDK CollateralFee and BenefactorManager types",
            "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/generated/suiusde/collateral_fee.ts",
            ["fees"],
          ),
        ],
        rationale:
          "Deployed Sui Move package 0xb81bd7d3d18ed48c31286ac66c2dc7f301a8b57227130de0dbddd5f7aa3a0ccc hard-caps both mint and redeem fees via constants::max_fee_bps() = 100 bps (1.00%), enforced by collateral_fee::validate on both set_collateral_default_fees and set_benefactor_redeem_fee. At pinned Sui checkpoint 348506669 (2026-11-23T23:20:02Z), sole collateral USDC has default_fee.redeem = 10 bps and all 12 benefactors have empty per-benefactor collateral_fees overrides. The conservative 100 bps protocol ceiling bounds all-benefactor redemption fees under the deployed package; package UpgradeCap governance and Sui gas remain separate.",
      },
    },
    holderEligibility: "whitelisted-primary",
    routeExitCorrelation: "wrapper-to-parent-dependency",
    reviewedAt: "2026-11-23",
    docs: [
      sourceRef("Sui/Ethena suiUSDe announcement", "https://www.sui.io/blog/suig-ethena-suiusde-stablecoin", [
        "route",
        "access",
      ]),
      sourceRef("SuiUSDe SDK README", "https://github.com/ethena-labs/suiusde-sdk", ["route", "access", "settlement"]),
      sourceRef("SDK redemption transaction builder", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/redeem.ts", [
        "route",
        "settlement",
      ]),
      sourceRef("SDK role-gated action surface", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/suiusde.ts", [
        "route",
        "access",
        "settlement",
      ]),
      sourceRef("SDK config and pause state", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/generated/suiusde/config.ts", [
        "capacity",
        "access",
      ]),
      sourceRef("SDK redemption limiter", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/generated/suiusde/limiter.ts", [
        "capacity",
        "access",
      ]),
      sourceRef("SDK collateral query", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/suiusde.ts", [
        "capacity",
        "fees",
      ]),
    ],
  }),
  ...defineConfigFamily(
    [
      {
        id: "tmxn-tenbin",
        controllerAddress: "0xb5ebdec6da02119dd7beb4782c181261f8bfecc2",
        vaultAddress: "0x43e3f5e27422c3a938269368eb7c3a3b545bb6ca",
        symbol: "tMXN",
        vaultUsdcObserved: "451,180.52 USDC",
      },
      {
        id: "tbrl-tenbin",
        controllerAddress: "0x0ef47cc8e244dbc8628fdeffd4ee4dd747d14081",
        vaultAddress: "0xe275a69b93a5745e1560ee82d033205d323bfad9",
        symbol: "tBRL",
        vaultUsdcObserved: "355,144.70 USDC",
      },
    ],
    ({ id: _id, controllerAddress, vaultAddress, symbol, vaultUsdcObserved }) => {
      const docs = [
        sourceRef("Tenbin: Minting and Redemption", "https://docs.tenbinlabs.xyz/solution-overview/minting-and-redemption.md", [
          "route",
          "access",
          "settlement",
        ]),
        sourceRef("Tenbin: Protocol Pricing", "https://docs.tenbinlabs.xyz/solution-overview/minting-and-redemption/protocol-pricing.md", [
          "fees",
        ]),
        sourceRef("Tenbin: Conditional Market Adjustment Fee", "https://docs.tenbinlabs.xyz/hedging-and-risk/peg-mechanism/conditional-market-adjustment-fee.md", [
          "fees",
        ]),
        sourceRef("Tenbin: Collateral Management", "https://docs.tenbinlabs.xyz/hedging-and-risk/collateral-management.md", [
          "capacity",
          "settlement",
        ]),
        sourceRef("Tenbin: Cosigned vs Standard Orders", "https://docs.tenbinlabs.xyz/solution-overview/minting-and-redemption/cosigned-vs-standard-orders.md", [
          "route",
          "fees",
          "settlement",
        ]),
        sourceRef("Tenbin Foundation Terms of Use (updated July 13, 2026)", "https://tenbinlabs.xyz/terms-of-use", [
          "route",
          "access",
          "fees",
          "settlement",
        ]),
        sourceRef(`Tenbin ${symbol} Controller verified source (block 26505955)`, `https://eth.blockscout.com/api/v2/smart-contracts/${controllerAddress}`, [
          "route",
          "access",
          "capacity",
          "settlement",
        ]),
      ];
      return defineStablecoinRedeemConfig({
        reviewedAt: "2026-11-27",
        accessModel: "whitelisted-onchain",
        holderEligibility: "whitelisted-primary",
        executionModel: "rules-based-nav",
        settlementModel: "queued",
        outputAssets: ["usdc-circle"],
        capacityModel: { kind: "unquantified" },
        costModel: documentedVariableFee(
          "Tenbin charges no fixed default redemption fee under normal market conditions, but passes through gas, FCM/NFA commissions, and hedge-unwind execution costs, plus a volatility spread on cosigned user-executed orders and a Conditional Market Adjustment Fee when hedge carry diverges.",
          "formula",
        ),
        v9RouteReviewTerms: {
          scoringDisposition: "bounded-terms-gap",
          missingScoringFields: ["capacity", "cost", "settlement"],
          rationale: `KYC-approved signers submit EIP-712 orders that settle on-chain through Controller ${controllerAddress} only after discretionary cosigning by Tenbin's backend HSM key, burning ${symbol} for USDC. Executable capacity depends on live CollateralManager/Morpho V2 vault liquidity (${vaultAddress}, ${vaultUsdcObserved} at block 26505955) and off-chain hedge unwind capacity, backend approval timing is not bounded on-chain, and pass-through execution costs and conditional adjustment fees are not bounded statically.`,
          reviewedAt: "2026-11-27",
          docs,
        },
        docs,
      });
    },
  ),
  "usdhl-felix": defineStablecoinRedeemConfig({
    outputAssets: ["m-m0"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["m-m0"],
    },
    reviewedAt: "2026-11-27",
    totalScoreCap: 70,
    costModel: fixedFee(
      0,
      "Zero protocol fee to unwrap USDhl 1:1 into M0 M directly on HyperEVM (gas only).",
    ),
    docs: [
      sourceRef("USDhl architecture documentation", "https://usefelix.gitbook.io/usdhl/usdhl-architecture", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "Verified USDHL MExtension source on HyperEVMScan",
        "https://hyperevmscan.io/address/0xdb170bfe627a39145147e6ff9b258bdb59e6b4e8#code",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef("Felix USDhl sunsetting documentation", "https://usefelix.gitbook.io/usdhl/sunsetting-usdhl", [
        "access",
      ]),
    ],
  }),
  "iusd-initia": (() => {
    const docs = [
      sourceRef("Zellic iUSD Vault audit (March 2026)", "https://github.com/initia-labs/audits/blob/main/zellic_initia_iusd_vault_mar_04_2026.pdf", ["route", "access", "fees", "settlement"]),
      sourceRef("Deployed Initia vault Move ABI", "https://rest.initia.xyz/initia/move/v1/accounts/0x2981d7952151389d3820c4d4e2602e6ce4e8df7c2675ef88626efa110fa20aa6/modules/vault", ["route", "fees"]),
      sourceRef("Initia Skip Move adaptor", "https://github.com/initia-labs/skipapi-move-integration", ["route"]),
      sourceRef("Initia block 24024871 (vault backing pin)", "https://rpc.initia.xyz/block?height=24024871", ["route"]),
      sourceRef("Initia vault transaction index (burn E3AD48309EBA2C5AAD0982DD937B7D621757E73E5254A82E7E780F9455F400D4)", "https://indexer.initia.xyz/indexer/tx/v1/txs/by_account/0x2981d7952151389d3820c4d4e2602e6ce4e8df7c2675ef88626efa110fa20aa6", ["route", "access", "settlement"]),
    ];
    return defineStablecoinRedeemConfig({
      reviewedAt: "2026-12-02",
      accessModel: "permissionless-onchain",
      settlementModel: "atomic",
      executionModel: "deterministic-onchain",
      outputAssetType: "stable-single",
      outputAssets: ["usdc-circle"],
      routeExitCorrelation: "wrapper-to-parent-dependency",
      capacityModel: { kind: "unquantified" },
      routeStatus: "suspended",
      routeSuspension: {
        routeId: "redemption:iusd-initia:stablecoin-redeem",
        channel: "iUSD vault burn into USDC.inj",
        suspendedAt: "2026-12-16",
        reviewedAt: "2026-12-23",
        reviewer: "Pharos Initia halt review",
        reason: "Initia halted on December 16, 2026 at block 24692814, so no redemption can execute. At that block the vault held 590 USDC.inj against 1,449,615 iUSD, about 0.04% of supply.",
        sources: [{
          url: "https://rpc.initia.xyz/status",
          quote: "\"latest_block_height\":\"24692814\"",
        }],
      },
      costModel: fixedFee(0, "iUSD vault::burn takes no protocol fee parameter (gas only); IBC egress of USDC.inj to Injective/Circle is a separate hop."),
      v9RouteReviewTerms: {
        settlementModel: "atomic",
        settlementDelaySec: 0,
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity"],
        rationale:
          "Zellic's March 2026 audit confirms any iUSD holder can call burn to receive the requested registered base token. Successful burns from non-multisig sender init1969h868lqudyplqfstjgh9rg5unejcwdlz46ag at heights 23928868, 23927131, 23925840, and 23749251 establish permissionless atomic 1:1 settlement into registered USDC.inj. At Initia block 24024871 on November 28, 2026, the USDC.inj vault balance matched iUSD bank supply. The COMPATIBLE-upgradeable deployed Move module adds migration entrypoints absent from the audited source, and the source repository returns 404. USDC.inj is an IBC voucher with a 2.060464 USDC escrow discrepancy at the November 28 pin. The October 23 unbacked-mint incident remains open. Executable capacity remains unquantified pending an executable observer.",
        reviewedAt: "2026-12-02",
        docs,
      },
      docs,
    });
  })(),
  "siusd-infinifi": defineStablecoinRedeemConfig({
    reviewedAt: "2026-11-27",
    accessModel: "permissionless-onchain",
    settlementModel: "atomic",
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    outputAssets: ["iusd-infinifi"],
    routeExitCorrelation: "wrapper-to-parent-dependency",
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["iusd-infinifi"],
    },
    costModel: fixedFee(
      0,
      "Converting siUSD to iUSD through the infiniFi gateway uses the vault's current rate with no exit fee. Withdrawals stop while the protocol is paused or has unallocated losses.",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-11-27",
      docs: [
        sourceRef("infiniFi StakedToken documentation", "https://docs.infinifi.xyz/dev-docs/tokens/staked-token", ["route", "access", "settlement"]),
        sourceRef("Verified StakedToken (siUSD) source", "https://eth.blockscout.com/api/v2/smart-contracts/0xdbdc1ef57537e34680b898e1febd3d68c7389bcb", ["route", "capacity", "fees", "settlement"]),
        sourceRef("Verified InfiniFiGatewayV4 unstake source", "https://eth.blockscout.com/api/v2/smart-contracts/0x750136ac021a7149f0ee38141d0ba920cca1fc5d", ["route", "access", "fees", "settlement"]),
        sourceRef("Verified YieldSharingV3 loss and gate implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x0d5dbf208a9a7540018d204a9a0ad08a091407e5", ["capacity", "settlement"]),
      ],
    },
    docs: [
      sourceRef("infiniFi StakedToken documentation", "https://docs.infinifi.xyz/dev-docs/tokens/staked-token", ["route", "access", "settlement"]),
      sourceRef("Verified StakedToken (siUSD) source", "https://eth.blockscout.com/api/v2/smart-contracts/0xdbdc1ef57537e34680b898e1febd3d68c7389bcb", ["route", "capacity", "fees", "settlement"]),
      sourceRef("Verified InfiniFiGatewayV4 unstake source", "https://eth.blockscout.com/api/v2/smart-contracts/0x750136ac021a7149f0ee38141d0ba920cca1fc5d", ["route", "access", "fees", "settlement"]),
      sourceRef("Verified YieldSharingV3 loss and gate implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x0d5dbf208a9a7540018d204a9a0ad08a091407e5", ["capacity", "settlement"]),
      sourceRef("infiniFi risk disclosures", "https://docs.infinifi.xyz/risk-disclosures", ["capacity", "settlement"]),
    ],
  }),
  "bread-bread-coop": defineStablecoinRedeemConfig({
    reviewedAt: "2026-11-27",
    accessModel: "permissionless-onchain",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssetType: "stable-single",
    outputAssets: ["xdai-gnosis"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["xdai-gnosis"],
    },
    costModel: fixedFee(
      0,
      "Verified Bread.sol burn(amount, receiver) withdraws WXDAI from the Gnosis Savings xDAI ERC-4626 vault and unwraps to native xDAI 1:1 atomically with zero protocol fee.",
    ),
    docs: [
      sourceRefFull("Sourcify exact-match verified Bread implementation (Gnosis)", "https://repo.sourcify.dev/100/0x3146b62466b76642127b9f4fe34fa7cd9968bf96"),
      sourceRef("Gnosis Chain BREAD proxy contract", "https://gnosisscan.io/address/0xa555d5344f6fb6c65da19e403cb4c1ec4a1a5ee3", ["route", "access", "capacity"]),
      sourceRef("Gnosis Chain Savings xDAI vault contract", "https://gnosisscan.io/address/0xaf204776c7245bf4147c2612bf6e5972ee483701", ["capacity", "settlement"]),
      sourceRef("Bread Cooperative Solidarity Fund", "https://fund.bread.coop/", ["route", "fees", "access"]),
    ],
  }),
};
