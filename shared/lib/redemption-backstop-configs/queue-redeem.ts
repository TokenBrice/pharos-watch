import type { RedemptionBackstopConfig } from "./shared";
import { createRedemptionConfigBuilders, defineRecordEntries, finalizeBackstopRegistry } from "./factory";
import {
  cloneRedemptionBackstopConfig,
  documentedBoundSupplyFull,
  documentedVariableFee,
  undisclosedReviewedFee,
  fixedFee,
  queueRedeemBase,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "./shared";
import {
  REVIEWED_EXIT_CREDIT_AT,
  REVIEWED_FIRST_WAVE_AT,
  REVIEWED_REMEDIATION_AT,
  REVIEWED_STABLECOIN_AUDIT_AT,
  REVIEWED_YIELD_COVERAGE_WAVE_AT,
} from "./review-dates";

const REVIEWED_QUEUE_REDEMPTION_AT = REVIEWED_FIRST_WAVE_AT;
const REVIEWED_PHASE_4_COVERAGE_AT = "2026-05-10";

const {
  define: defineQueueRedeemConfig,
  reviewed: defineReviewedQueueRedeemConfig,
} = createRedemptionConfigBuilders(queueRedeemBase);

/** syrupUSDC and syrupUSDT share this 3-element docs[]; their cost prose
 *  diverges and stays inline at each entry. */
const mapleSyrupDocs = () => [
  sourceRef("Maple syrupUSDC / syrupUSDT withdrawals", "https://docs.maple.finance/syrupusdc-usdt-for-lenders/risk", [
    "route",
    "capacity",
    "settlement",
    "fees",
  ]),
  sourceRef("Maple Pools technical reference", "https://docs.maple.finance/technical-resources/pools/pools", [
    "route",
    "access",
    "settlement",
  ]),
  sourceRef(
    "Maple WithdrawalManager queue",
    "https://docs.maple.finance/technical-resources/withdrawal-managers/withdrawal-manager-queue",
    ["route", "capacity", "settlement"],
  ),
];

function erc4626ReserveTelemetryQueueConfig(options: {
  reviewedAt: string;
  accessModel?: RedemptionBackstopConfig["accessModel"];
  settlementModel?: RedemptionBackstopConfig["settlementModel"];
  executionModel?: RedemptionBackstopConfig["executionModel"];
  outputAssetType?: RedemptionBackstopConfig["outputAssetType"];
  outputAssets?: RedemptionBackstopConfig["outputAssets"];
  totalScoreCap?: number;
  costModel: RedemptionBackstopConfig["costModel"];
  docs: NonNullable<RedemptionBackstopConfig["docs"]>;
  v9RouteReviewTerms?: RedemptionBackstopConfig["v9RouteReviewTerms"];
}): RedemptionBackstopConfig {
  const {
    reviewedAt,
    accessModel,
    settlementModel,
    executionModel,
    outputAssetType,
    outputAssets,
    totalScoreCap,
    costModel,
    docs,
    v9RouteReviewTerms,
  } = options;

  return cloneRedemptionBackstopConfig({
    ...queueRedeemBase,
    ...documentedBoundSupplyFull(reviewedAt),
    capacityModel: { kind: "reserve-sync-metadata" },
    ...(accessModel ? { accessModel } : {}),
    ...(settlementModel ? { settlementModel } : {}),
    ...(executionModel ? { executionModel } : {}),
    ...(outputAssetType ? { outputAssetType } : {}),
    ...(outputAssets ? { outputAssets: [...outputAssets] } : {}),
    ...(totalScoreCap ? { totalScoreCap } : {}),
    costModel,
    docs,
    ...(v9RouteReviewTerms ? { v9RouteReviewTerms } : {}),
  });
}

const RAW_QUEUE_REDEEM_BACKSTOP_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "usdcx-movement": defineReviewedQueueRedeemConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
    outputAssets: ["usdc-circle"],
    executionModel: "opaque",
    settlementModel: "queued",
    // The reviewed note keeps the xReserve escrow balance as collateral
    // evidence only: it does not establish a funded instant/atomic exit, so the
    // route stays unquantified rather than publishing that read as capacity.
    capacityModel: { kind: "unquantified" },
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    costModel: {
      ...documentedVariableFee(
        "Circle's fees vary by destination. The 2 bps fee and $2 withdrawal charge cover only part of the cost. Optional forwarding can add $1.45 plus $0.50 and destination gas. Movement gas is extra.", "documented-variable",
      ),
      feeBpsMin: 0,
      feeBpsMax: 2,
      gasOrBridgeCostUsd: 2,
    },
    docs: [
      sourceRefFull("Circle xReserve", "https://www.circle.com/xreserve"),
      sourceRef("Circle xReserve fees (reviewed 2026-10-03)", "https://developers.circle.com/xreserve/references/fees", ["fees"]),
      sourceRef(
        "Circle xReserve asynchronous withdrawal completion",
        "https://developers.circle.com/xreserve/tutorials/initiate-a-withdrawal-as-a-remote-blockchain",
        ["route", "capacity", "access", "settlement"],
      ),
      sourceRefRouteCapacityAccess(
        "Movement USDCx announcement",
        "https://www.movementnetwork.xyz/article/introducing-usdcx-movements-native-usdc-backed-stablecoin",
      ),
    ],
  }),
  "earnusd-lido": defineQueueRedeemConfig({
    outputAssets: ["usdc-circle"],
    holderEligibility: "any-holder",
    capacityModel: {
      kind: "executable-observer",
      observerId: "lido-earnusd-queue",
      capacityUse: "diagnostic-only",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    costModel: documentedVariableFee(
      "Mellow can change the fee for queued withdrawals. An immediate withdrawal, when available, can also carry a penalty. Both charges were zero when checked. Gas and wallet fees are extra.",
      "formula",
    ),
    reviewedAt: "2026-10-05",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale: "Public USDC request/claim is established, but oracle reporting and funded batch processing have no guaranteed completion maximum. Sync liquidity and a rolling share limit are conditional diagnostics, not executed same-notional capacity. Mutable protocol fees are observed each run; all-in execution costs remain unmeasured.",
      reviewedAt: "2026-10-05",
      docs: [
        sourceRefFull("Lido earnUSD exact deployed queues", "https://docs.lido.fi/earn/deployment-contracts"),
        sourceRef("Mellow earnUSD withdrawal timing", "https://docs.mellow.finance/lido-earn/earnusd.md", ["route", "settlement"]),
      ],
    },
    docs: [
      sourceRefFull("Lido earnUSD exact deployed queues", "https://docs.lido.fi/earn/deployment-contracts"),
      sourceRef("Exact USDC async RedeemQueue implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x000000000c139266ba06170ed1deaca6d11903c1", ["route", "access", "fees", "settlement"]),
      sourceRef("Exact USDC SyncRedeemQueue implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x0000000038801c7281284f8f68b80b679f64a074", ["route", "capacity", "fees"]),
    ],
  }),
  "strusd-tori": defineQueueRedeemConfig({
    accessModel: "permissionless-onchain",
    holderEligibility: "issuer-discretionary",
    settlementModel: "days",
    executionModel: "deterministic-onchain",
    outputAssets: ["trusd-tori"],
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(0, "Tori explicitly states staking and unstaking are free; gas, rounding and downstream trUSD issuer repurchase are separate."),
    reviewedAt: "2026-10-15",
    docs: [
      sourceRefFull("Tori strUSD staking and unstaking", "https://docs.tori.finance/products/strusd.md"),
      sourceRefFull("Verified StakedTrUSD implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x6561272e3ebc9f2e07cdb12b7c474db9132b977a"),
      sourceRef("Tori holder-binding eligibility and suspension terms", "https://docs.tori.finance/legal/trusd-terms.md", ["access"]),
      sourceRef("Tori native and bridged deployments", "https://docs.tori.finance/resources/contracts.md", ["route"]),
    ],
  }),
  "syrupusdg-maple": defineQueueRedeemConfig({
    accessModel: "permissionless-onchain",
    outputAssets: ["usdg-paxos"],
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      0,
      "The native syrupUSDG PoolManager / WithdrawalManager queue path, reviewed at Ethereum block 26122343 (2026-10-04), transfers calculated NAV assets without a separate redemption-fee deduction. This is the native protocol redemption fee only, not a promise of par value or all-in zero cost: loan impairments, gas, wallet and third-party charges remain separate, as the Interface Terms section 1.4 states.",
    ),
    reviewedAt: "2026-10-03",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement"],
      rationale: "FIFO withdrawals depend on funded liquidity and impairments; the reported average below 24 hours is not a guaranteed completion maximum. Exact executable queue throughput remains unavailable. The reviewed native protocol fee is zero, while gas, wallet and third-party costs remain separate.",
      reviewedAt: "2026-10-05",
      docs: [
        sourceRefFull("Maple syrupUSDG withdrawal risk disclosures", "https://docs.maple.finance/legal/syrupusdc-and-syrupusdt-risks.md"),
        sourceRef("Exact syrupUSDG queue implementation (reviewed 2026-12-22)", "https://eth.blockscout.com/api/v2/smart-contracts/0x9dafee2bfc8eeb46c4fa80c998bc0c7e4804c644", ["route", "fees"]),
      ],
    },
    docs: [
      sourceRefFull("Maple syrupUSDG withdrawal risk disclosures", "https://docs.maple.finance/legal/syrupusdc-and-syrupusdt-risks.md"),
      sourceRef("Maple defaults and impairments", "https://docs.maple.finance/legal/syrupusdc-and-syrupusdt-defaults-and-impairments.md", ["capacity", "settlement"]),
      sourceRef("Exact syrupUSDG deployed contract", "https://eth.blockscout.com/api/v2/smart-contracts/0x87b65c4aaffa76881f9e96f3e7ed945ddfc3cd7a", ["route", "access"]),
      sourceRef("Exact syrupUSDG queue implementation (reviewed 2026-12-22)", "https://eth.blockscout.com/api/v2/smart-contracts/0x9dafee2bfc8eeb46c4fa80c998bc0c7e4804c644", ["route", "fees"]),
      sourceRef("Maple Interface Terms section 1.4 (reviewed 2026-10-05)", "https://docs.maple.finance/legal/interface-terms-of-use-syrupusdc-and-syrupusdt.md", ["fees"]),
    ],
  }),
  "susdat-saturn": defineQueueRedeemConfig({
    reviewedAt: "2026-10-07",
    holderEligibility: "any-holder",
    outputAssets: ["usdat-saturn"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "saturn-v2-queue",
      capacityUse: "diagnostic-only",
      requiredOutputAssetKeys: ["usdat-saturn"],
    },
    costModel: documentedVariableFee(
      "Saturn sets the withdrawal fee when it processes the request. The cost depends on whether Regular or Elevated mode applies at that time, the amount and network gas.",
      "formula",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      reviewedAt: "2026-10-07",
      rationale: "Operator-gated processing can skip requests and has no guaranteed completion maximum. Separate share and queue USDat balances, NFT counts and current process-time fees are diagnostics, not funded capacity or an all-in cost ceiling for a new holder request.",
      docs: [
        sourceRef("Saturn sUSDat overview (reviewed 2026-10-07)", "https://saturncredit.gitbook.io/saturn-docs/solution/susdat-overview.md", ["route", "fees", "settlement"]),
        sourceRef("Native StakedUSDat implementation (reviewed 2026-10-07)", "https://sourcify.dev/server/v2/contract/1/0x2b7074cf6681382b70e239063931ebe83c0f4e0a?fields=sources,abi,runtimeMatch", ["route", "fees", "settlement"]),
        sourceRef("Native WithdrawalQueueERC721 implementation (reviewed 2026-10-07)", "https://sourcify.dev/server/v2/contract/1/0xdaf6f8523d7a707d173a12041e1523fdf1373f23?fields=sources,abi,runtimeMatch", ["route", "access", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("Saturn V2 deployment runbook", "https://raw.githubusercontent.com/saturn-organization/saturn-yield-dollar/main/docs/v2-deployment-runbook.md", ["route", "access", "fees", "settlement"]),
      sourceRef("Native StakedUSDat implementation", "https://sourcify.dev/server/v2/contract/1/0x2b7074cf6681382b70e239063931ebe83c0f4e0a?fields=sources,abi,runtimeMatch", ["route", "capacity", "access", "fees"]),
      sourceRef("Saturn sUSDat overview (reviewed 2026-10-07)", "https://saturncredit.gitbook.io/saturn-docs/solution/susdat-overview.md", ["route", "access", "fees", "settlement"]),
      sourceRef("Native WithdrawalQueueERC721 implementation (reviewed 2026-10-07)", "https://sourcify.dev/server/v2/contract/1/0xdaf6f8523d7a707d173a12041e1523fdf1373f23?fields=sources,abi,runtimeMatch", ["route", "access", "fees", "settlement"]),
    ],
  }),
  "susdx-axis": defineQueueRedeemConfig({
    reviewedAt: "2026-10-05",
    outputAssets: ["usdx-axis"],
    capacityModel: { kind: "unquantified" },
    costModel: undisclosedReviewedFee("No complete holder fee commitment; issuer terms permit fees and third-party/gas costs."),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      reviewedAt: "2026-10-05",
      rationale: "The eligibility cooldown does not bound privileged servicing; reserved burned-share liabilities are not capacity for new requests.",
      docs: [sourceRef("Axis asynchronous servicing", "https://docs.axis.to/risk/custody-liquidity-risk.md", ["route", "settlement"])],
    },
    docs: [
      sourceRef("Axis asynchronous servicing", "https://docs.axis.to/risk/custody-liquidity-risk.md", ["route", "capacity", "access", "settlement"]),
      sourceRef("Axis terms of service", "https://www.axis.to/terms-of-service", ["fees", "settlement"]),
    ],
  }),
  "alusd-alchemix": (() => {
    const sourcifyTargets = [
      {
        label: "Verified Ethereum V3 Transmuter bytecode on Sourcify (exact match, 0x2584…0cb9)",
        url: "https://sourcify.dev/server/v2/contract/1/0x2584e8b0616b3e750492c9629a3b27679c410cb9?fields=all",
      },
      {
        label: "Verified Optimism V3 Transmuter bytecode on Sourcify (exact match, 0x693b…b281)",
        url: "https://sourcify.dev/server/v2/contract/10/0x693b7594ae0633d9c5574d0da46a040f92f5b281?fields=all",
      },
      {
        label: "Verified Arbitrum V3 Transmuter bytecode on Sourcify (exact match, 0x693b…b281)",
        url: "https://sourcify.dev/server/v2/contract/42161/0x693b7594ae0633d9c5574d0da46a040f92f5b281?fields=all",
      },
    ] as const;
    return defineQueueRedeemConfig({
      accessModel: "permissionless-onchain",
      executionModel: "deterministic-onchain",
      settlementModel: "queued",
      outputAssetType: "nav",
      unresolvedOutputAssetKeys: [
        "asset:ethereum:mixusdc",
        "asset:optimism:mixusdc",
        "asset:arbitrum:mixusdc",
      ],
      unresolvedOutputDisposition: "reviewed-external",
      // The unused queue space (see notes) is room to enter a 90-152 day term, not a buffer a
      // holder can draw on now, so it is not recorded as fixed-usd immediate capacity.
      capacityModel: { kind: "unquantified" },
      costModel: documentedVariableFee(
        "0% vested transmutationFee at review (admin-mutable up to 100%, read at claim); early exitFee 1% Eth/OP, 2.5% Arb on unvested alUSD; bad-debt haircut applies",
        "documented-variable",
      ),
      reviewedAt: "2026-12-02",
      v9RouteReviewTerms: {
        settlementModel: "queued",
        // Transmuter.createRedemption fixes each position's maturity at block.number +
        // timeToTransmute (no pause switch on createRedemption/claimRedemption). Pinned via
        // Dwellir RPC at 2026-12-02 blocks (reproduced 2026-12-03): Ethereum block 26544304
        // (0x89f1…55d0, 18:43:35Z), 870,000 blocks x 12s = 10,440,000s (120.8d); Optimism
        // block 160319128 (0x1d89…38bb, 18:43:53Z), 3,888,000 L2 blocks x 2s = 7,776,000s
        // (90d); Arbitrum block 529534542 (0xa79e…da73a, 18:44:01Z), 1,095,750 blocks x 12s =
        // 13,149,000s (152.2d; Solidity block.number on Arbitrum tracks L1 blocks, confirmed
        // by PositionCreated receipts). Block times are nominal. 13,149,000s is the longest
        // nominal term for new positions at the reviewed blocks (two pre-existing positions
        // opened under earlier longer terms still had up to ~13,610,630s remaining; all sit
        // above the 604,800s (>7d) worst settlement band). The 3-of-7 Safe admin can change
        // timeToTransmute for new positions via setTransmutationTime.
        settlementDelaySec: 13_149_000,
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity", "cost"],
        rationale:
          "The term is fixed per position on-chain at creation with no pause switch, so nominal new-position settlement is bounded. Capacity is not: new stakes are limited by an admin-set depositCap and by V3 issuance, both of which move, and no executable observer reads them. Cost is not: transmutationFee and exitFee are admin-mutable up to 10,000 bps and read live at claim, and the vested payout carries a bad-debt haircut, so the values read at the 2026-12-02 pins are not an all-in bound.",
        reviewedAt: "2026-12-02",
        docs: [
          ...sourcifyTargets.map(({ label, url }) => sourceRef(label, url, ["route", "access", "settlement"])),
          sourceRef("Alchemix V3 Transmuter source (pinned): createRedemption, claimRedemption, timeToTransmute", "https://github.com/alchemix-finance/v3/blob/356aba99fc35f6475c8006fab1b2bffd21d008ca/src/Transmuter.sol", [
            "route",
            "settlement",
          ]),
          sourceRef("Alchemix V3 Transmuter docs", "https://docs.alchemix.fi/user/concepts/transmuter", ["route", "settlement"]),
        ],
      },
      docs: [
        ...sourcifyTargets.map(({ label, url }) => sourceRef(label, url, ["route", "fees", "access", "settlement"])),
        sourceRef("Alchemix V3 Transmuter docs", "https://docs.alchemix.fi/user/concepts/transmuter", ["route", "settlement"]),
        sourceRef("Official Alchemix V3 Ethereum contracts", "https://docs.alchemix.fi/dev/contracts/ethereum", ["route"]),
        sourceRef("Official Alchemix V3 Optimism contracts", "https://docs.alchemix.fi/dev/contracts/optimism", ["route"]),
        sourceRef("Official Alchemix V3 Arbitrum contracts", "https://docs.alchemix.fi/dev/contracts/arbitrum", ["route"]),
        sourceRef("Alchemix V3 Transmuter source (pinned)", "https://github.com/alchemix-finance/v3/blob/356aba99fc35f6475c8006fab1b2bffd21d008ca/src/Transmuter.sol", [
          "route",
          "fees",
          "access",
          "settlement",
        ]),
      ],
    });
  })(),
  "alusdb-alchemix": (() => {
    const baseSourcifyUrl =
      "https://sourcify.dev/server/v2/contract/8453/0x5B1c7180C630d3B2b6782Df70f43aE5Ea80425ba?fields=all";
    const baseStatePinUrl = "https://basescan.org/block/65076908";
    return defineQueueRedeemConfig({
      reviewedAt: "2026-12-02",
      accessModel: "permissionless-onchain",
      settlementModel: "queued",
      executionModel: "deterministic-onchain",
      outputAssetType: "nav",
      unresolvedOutputAssetKeys: ["asset:base:mixusdc"],
      unresolvedOutputDisposition: "reviewed-external",
      capacityModel: { kind: "unquantified" },
      costModel: documentedVariableFee(
        "0% vested transmutationFee at review (admin-mutable up to 100%, read at claim); early exitFee 1% on unvested alUSDb; bad-debt haircut applies",
        "documented-variable",
      ),
      v9RouteReviewTerms: {
        settlementModel: "queued",
        // Transmuter.createRedemption fixes each position's maturity at block.number +
        // timeToTransmute (no pause switch on createRedemption/claimRedemption). Pinned at
        // Base block 65076908 (0x3619…9206, 2026-12-02T10:02:37Z): timeToTransmute is
        // 12,096,000 Base blocks. Base has produced 200 ms blocks since about block
        // 53,556,125 (2026-11-05), so the nominal new-position term is 2,419,200 s (28
        // days). Block times are nominal; the 3-of-7 Safe admin can change timeToTransmute
        // for new positions via setTransmutationTime. Re-review on setTransmutationTime or
        // a Base block-time change.
        settlementDelaySec: 2_419_200,
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity", "cost"],
        rationale:
          "createRedemption is permissionless with no pause switch and fixes each position's maturationBlock at deposit, so the nominal new-position vesting term is bounded (consistent with alusd-alchemix v4.59; MYT delivery shortfalls sit in the capacity and cost gaps below). Capacity is not: at Base block 65076908 the Transmuter held 523,083.75 alUSDb locked against 1,870,545.76 alUSDb issued with depositCap at int256.max, so the binding entry limit moves with locked stakes and issuance, and no exact-route reader measures claimable MYT or the separate MYT-to-USDC exit. Cost is not: transmutationFee (0 bps at review) and exitFee (100 bps) are admin-mutable up to 10,000 bps and read live at claim, and bad debt scales vested payouts down pro rata, so the values read at the pin are not an all-in bound.",
        reviewedAt: "2026-12-02",
        docs: [
          sourceRef(
            "Verified Base V3 Transmuter bytecode on Sourcify (exact match, 0x5B1c…25ba)",
            baseSourcifyUrl,
            ["route", "access", "settlement"],
          ),
          sourceRef(
            "Base block 65076908 (2026-12-02T10:02:37Z, hash 0x3619…9206): pinned Base state reads (timeToTransmute 12,096,000 blocks)",
            baseStatePinUrl,
            ["route", "settlement"],
          ),
          sourceRef("Alchemix Transmuter docs", "https://docs.alchemix.fi/user/concepts/transmuter", [
            "route",
            "settlement",
          ]),
          sourceRef("Alchemix alAssets docs: alUSDb on Base (four-week Transmuter term)", "https://docs.alchemix.fi/user/concepts/alAssets", [
            "route",
            "settlement",
          ]),
        ],
      },
      docs: [
        sourceRef(
          "Verified Base V3 Transmuter bytecode on Sourcify (exact match, 0x5B1c…25ba)",
          baseSourcifyUrl,
          ["route", "access", "fees", "settlement"],
        ),
        sourceRef(
          "Base block 65076908 (2026-12-02T10:02:37Z, hash 0x3619…9206): pinned Base state reads (timeToTransmute 12,096,000, transmutationFee 0, exitFee 100)",
          baseStatePinUrl,
          ["route", "fees", "settlement"],
        ),
        sourceRef("Alchemix Base contract addresses", "https://docs.alchemix.fi/dev/contracts/base", ["route"]),
        sourceRef("Alchemix Transmuter docs", "https://docs.alchemix.fi/user/concepts/transmuter", [
          "route",
          "settlement",
        ]),
        sourceRef("Alchemix alAssets docs: alUSDb on Base (four-week Transmuter term)", "https://docs.alchemix.fi/user/concepts/alAssets", [
          "route",
          "settlement",
        ]),
      ],
    });
  })(),
  "iusd-infinifi": defineQueueRedeemConfig({
    outputAssets: ["usdc-circle"],
    // No configured fallback: an unreadable gate/queue probe withholds route
    // telemetry, and a failed read must not publish positive capacity (R2).
    capacityModel: {
      kind: "reserve-sync-metadata",
    },
    costModel: fixedFee(0, "infiniFi lists 1:1 minting and redemption against USDC with no fees."),
  }),
  "dusd-dialectic": defineQueueRedeemConfig({
    outputAssets: ["usdc-circle"],
    accessModel: "permissionless-onchain",
    holderEligibility: "issuer-discretionary",
    settlementModel: "queued",
    executionModel: "opaque",
    capacityModel: {
      kind: "reserve-sync-metadata",
      liveCapacityConfidence: "documented-bound",
      basis: "live-proxy-buffer",
    },
    costModel: fixedFee(0, "The reviewed standard AsyncRedeemer implementation does not charge a DUSD redemption fee"),
    routeStatus: "open",
    routeExitCorrelation: "same-protocol-liquidity",
    reviewedAt: "2026-09-03",
    docs: [
      sourceRef("Makina Machine lifecycle", "https://docs.makina.finance/concepts/architecture/lifecycle", [
        "route",
        "settlement",
      ]),
      sourceRef("Makina redemptions", "https://docs.makina.finance/concepts/architecture/machine/redemptions", [
        "route",
        "capacity",
        "access",
        "settlement",
      ]),
      sourceRefRouteCapacity("Makina DUSD strategy", "https://makina.finance/strategy/dusd"),
      sourceRef(
        "DUSD AsyncRedeemer sanctions-check implementation",
        "https://eth.blockscout.com/address/0x18a68a9ef93960c27894b5661b510980a6a93baf?tab=contract",
        ["route", "fees", "access", "settlement"],
      ),
      sourceRef("DUSD Machine Terms", "https://makina.finance/MeccanicoToS.pdf", [
        "route",
        "access",
        "settlement",
      ]),
    ],
  }),
  "usdf-falcon": defineQueueRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdt-tether", "usdc-circle", "fdusd-first-digital"],
    accessModel: "issuer-api",
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      0,
      "Falcon docs state users bear gas and execution costs while Falcon does not charge a separate protocol-specific redemption fee",
    ),
    reviewedAt: REVIEWED_QUEUE_REDEMPTION_AT,
    docs: [
      sourceRef(
        "Falcon redeem guide",
        "https://docs.falcon.finance/resources/quick-app-guide/navigating-the-swap-tab/redeem",
        ["route", "settlement", "access"],
      ),
      sourceRef("Falcon FAQ", "https://docs.falcon.finance/resources/frequently-asked-questions-faq", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef("Falcon transparency API", "https://api.falcon.finance/api/v1/transparency", ["capacity"]),
    ],
    v9RouteReviewTerms: {
      minRedeemUsd: 10_000,
      reviewedAt: "2026-10-20",
      docs: [
        sourceRef("Falcon redeem guide: minimum and account-credit cooldown, retrieved 2026-10-20", "https://docs.falcon.finance/resources/quick-app-guide/navigating-the-swap-tab/redeem/", ["route", "access", "settlement"]),
        sourceRef("Falcon withdrawal guide: separate wallet withdrawal subject to a fee, retrieved 2026-10-20", "https://docs.falcon.finance/resources/quick-app-guide/navigating-the-transfer-tab/withdraw-assets/", ["route", "fees", "settlement"]),
        sourceRef("Falcon FAQ: zero protocol-specific fee, passed-through gas and execution, retrieved 2026-10-20", "https://docs.falcon.finance/resources/frequently-asked-questions-faq/", ["route", "fees", "access", "settlement"]),
        sourceRef("Falcon terms dated 11 August 2026: fee discretion and suspension, retrieved 2026-10-20", "https://docs.falcon.finance/resources/terms-of-use/", ["route", "fees", "access", "settlement"]),
      ],
    },
  }),
  "syrupusdc-maple": erc4626ReserveTelemetryQueueConfig({
    reviewedAt: REVIEWED_QUEUE_REDEMPTION_AT,
    accessModel: "permissionless-onchain",
    costModel: fixedFee(
      0,
      "Maple WithdrawalManager processes queued shares into assets at the current exchange rate without a separate protocol redemption fee or withdrawal penalty. This zero is protocol-only; NAV impairments, gas, wallet and third-party costs remain separate.",
    ),
    docs: [
      ...mapleSyrupDocs(),
      sourceRef("Maple FAQ operational withdrawal timing (reviewed 2026-10-07)", "https://docs.maple.finance/syrupusdc-usdt-usdg-for-lenders/faq", ["route", "settlement"]),
      sourceRef("Maple withdrawal risk disclosure (reviewed 2026-10-07)", "https://docs.maple.finance/legal/syrupusdc-and-syrupusdt-risks", ["route", "settlement"]),
    ],
  }),
  "syrupusdt-maple": erc4626ReserveTelemetryQueueConfig({
    reviewedAt: REVIEWED_QUEUE_REDEMPTION_AT,
    accessModel: "permissionless-onchain",
    costModel: fixedFee(
      0,
      "Maple docs state syrupUSDC and syrupUSDT are redeemed at the smart-contract exchange rate with no slippage and no separate protocol redemption fee (mirrors syrupUSDC)",
    ),
    docs: [
      ...mapleSyrupDocs(),
      sourceRef("Maple syrupUSDT FAQ operational timing (accessed 2026-10-10; Sol L34SyrupUSDT)", "https://docs.maple.finance/syrupusdc-usdt-usdg-for-lenders/faq.md", ["route", "settlement"]),
      sourceRef("Maple syrupUSDT withdrawal risk disclosure (accessed 2026-10-10; Sol L34SyrupUSDT)", "https://docs.maple.finance/legal/syrupusdc-and-syrupusdt-risks.md", ["route", "settlement"]),
    ],
  }),
  "susdai-usd-ai": defineReviewedQueueRedeemConfig("2026-04-04", {
    costModel: documentedVariableFee(
      "sUSDai uses a lower valuation for redemptions than for deposits when the two estimates differ. The spread varies with loan repayments, so the cost depends on the redemption price.",
      "formula",
    ),
    reviewedAt: "2026-10-07",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["cost", "settlement"],
      reviewedAt: "2026-10-07",
      rationale: "The conservative redemption NAV creates a variable pricing spread with no same-notional cost ceiling. FIFO ERC-7540 windows require privileged servicing when sufficient USDai is available; the example 30-day window is not a guaranteed redemption date or end-to-end completion maximum.",
      docs: [
        sourceRef("USD.AI Terms of Service (reviewed 2026-10-07)", "https://docs.usd.ai/terms-of-service/usd.ai-terms-of-service", ["route", "fees", "settlement"]),
        sourceRef("USD.AI technical protocol overview (reviewed 2026-10-07)", "https://docs.usd.ai/technical-overview/technical-protocol-overview", ["route", "settlement"]),
        sourceRef("USD.AI sUSDai withdrawal estimates (reviewed 2026-10-07)", "https://docs.usd.ai/depositor/susdai/susdai-withdrawal-estimates", ["fees"]),
      ],
    },
    docs: [
      sourceRef("USD.AI FAQ", "https://docs.usd.ai/faq/usdai-and-susdai-101", ["route", "capacity", "settlement"]),
      sourceRef("USDai product page", "https://usd.ai/usdai", ["route", "settlement"]),
      sourceRef(
        "USD.AI sUSDai withdrawal estimates (reviewed 2026-10-03)",
        "https://docs.usd.ai/depositor/susdai/susdai-withdrawal-estimates",
        ["fees"],
      ),
      sourceRef("USD.AI Terms of Service (reviewed 2026-10-07)", "https://docs.usd.ai/terms-of-service/usd.ai-terms-of-service", ["route", "fees", "settlement"]),
      sourceRef("USD.AI technical protocol overview (reviewed 2026-10-07)", "https://docs.usd.ai/technical-overview/technical-protocol-overview", ["route", "settlement"]),
    ],
  }),
  "asusdf-astherus": defineQueueRedeemConfig({
    capacityModel: { kind: "unquantified" },
    reviewedAt: "2026-05-14",
    settlementModel: "same-day",
    executionModel: "rules-based-nav",
    costModel: fixedFee(0, "Aster FAQ says there are no fees to mint or withdraw asUSDF"),
    docs: [
      sourceRefFull("Aster asUSDF FAQ", "https://docs.asterdex.com/usdf-stablecoin/overview/faqs"),
      sourceRef("Aster Earn asUSDF", "https://docs.asterdex.com/earn/overview/mint-asusdf", ["route"]),
    ],
  }),
  "susd1plus-lorenzo": defineQueueRedeemConfig({
    reviewedAt: "2026-12-22",
    settlementModel: "days",
    executionModel: "rules-based-nav",
    routeStatus: "suspended",
    routeSuspension: {
      routeId: "redemption:susd1plus-lorenzo:queue-redeem",
      channel: "Lorenzo sUSD1+ queued withdrawal into USD1",
      suspendedAt: "2026-12-23",
      reviewedAt: "2026-12-23",
      reviewer: "Pharos Lorenzo redemption review",
      reason: "Lorenzo has not posted a Unit NAV on BNB Chain since November 6, 2026, so withdrawals requested since November 3 cannot be claimed. At block 140991625 on December 23 the vault held 570 USD1. This is an on-chain observation as of the date shown, not an issuer announcement or an inferred onset. DEX trading is separate.",
      sources: [{
        url: "https://bscscan.com/address/0x972c27ee69b19d7648cef365700c22713a9a31fd#code",
        quote: "should wait more than two periods",
      }],
    },
    outputAssetType: "stable-single",
    outputAssets: ["usd1-world-liberty-financial"],
    capacityModel: { kind: "unquantified" },
    costModel: fixedFee(
      0,
      "Lorenzo states it does not charge user deposit or withdrawal fees; yield is distributed net of protocol and execution service fees",
    ),
    docs: [
      sourceRefFull("Lorenzo USD1+ OTF launch", "https://medium.com/@lorenzoprotocol/usd1-mainnet-launch-72550abac2ed"),
      sourceRef("Lorenzo OTF app", "https://app.lorenzo-protocol.xyz/otf", ["route", "access", "settlement"]),
      sourceRef("Lorenzo website", "https://lorenzo-protocol.xyz/home", ["capacity"]),
      sourceRef("Lorenzo sUSD1+ OTF Redemption Guide (March 27, 2026)", "https://lorenzo-protocol.ghost.io/susd1-otf-redemption-guide/", ["route", "access", "settlement", "fees"]),
    ],
  }),
  "fxsave-f-x-protocol": erc4626ReserveTelemetryQueueConfig({
    reviewedAt: "2026-10-24",
    settlementModel: "same-day",
    outputAssets: ["fxusd-f-x-protocol", "usdc-circle"],
    outputAssetType: "stable-basket",
    costModel: fixedFee(
      0,
      "The standard fxSAVE requestRedeem/claim path burns shares, requests fxSP redemption and, after the fxSP cooldown, pays the pro-rata fxUSD and USDC legs with no protocol fee; the optional instant path charges instantRedeemFeeRatio instead",
    ),
    docs: [
      sourceRef("Integrating fxSAVE", "https://fxprotocol.gitbook.io/fx-docs/developers/integrating-fxsave", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef("f(x) Stability Pool", "https://fxprotocol.gitbook.io/fx-docs/f-x-protocol-mechanisms/stability-pool", ["route"]),
      sourceRef(
        "SavingFxUSD implementation (verified source, reviewed 2026-10-24)",
        "https://eth.blockscout.com/api/v2/smart-contracts/0xe4031e271809d20074e4bef1caeefec5f710e8a6",
        ["route", "access", "capacity", "fees", "settlement"],
      ),
      sourceRef(
        "fxSP FxUSDBasePool implementation (verified source, reviewed 2026-10-24)",
        "https://eth.blockscout.com/api/v2/smart-contracts/0x9cfefd90d4c8428d4cbac9baaa6d52c6ba7897f9",
        ["route", "capacity", "fees", "settlement"],
      ),
    ],
  }),
  "witry-brix": defineQueueRedeemConfig({
    reviewedAt: "2026-12-22",
    capacityModel: { kind: "unquantified" },
    outputAssets: ["itry-brix"],
    accessModel: "whitelisted-onchain",
    settlementModel: "queued",
    executionModel: "rules-based-nav",
    costModel: fixedFee(
      0,
      "Standard wiTRY withdrawals after the cooldown carry no protocol exit fee. Any wiTRY holder can use fast redemption to skip the cooldown, but on Ethereum the receiving address must be approved for iTRY. Brix can set the fast redemption fee up to 2,000 bps. It was 0 bps on 2026-12-22. Gas and cross-chain transfer costs are separate.",
    ),
    docs: [
      sourceRefFull("Brix iTRY audit scope overview", "https://hackmd.io/@EKJz7PaeT2GeAUJS83WWVw/SJPLb3QZWe"),
      sourceRefRouteCapacityAccess("Code4rena Brix Money audit repository", "https://github.com/code-423n4/2025-11-brix-money"),
      sourceRef("Brix website", "https://www.brix.money/", ["route", "access"]),
      sourceRef(
        "wiTRY verified source (Sourcify, reviewed 2026-10-03)",
        "https://sourcify.dev/server/v2/contract/1/0xe346c29b5b60ef870b9724c57ccfbbc631e47dee?fields=sources,abi",
        ["fees"],
      ),
      sourceRef(
        "wiTRY instant redeem forwarder verified source",
        "https://sourcify.dev/server/v2/contract/1/0x1311052a008bf737ca3d0ce749a5cf8703a7ab8f?fields=sources",
        ["route", "access", "fees", "settlement"],
      ),
    ],
  }),
  "stkgho-umbrella-aave": erc4626ReserveTelemetryQueueConfig({
    reviewedAt: REVIEWED_PHASE_4_COVERAGE_AT,
    costModel: fixedFee(
      0,
      "Aave Umbrella StakeToken docs describe ERC-4626 redeem/withdraw after cooldown with no exit fee",
    ),
    docs: [
      sourceRef("Aave Umbrella unstake guide", "https://aave.com/help/umbrella/unstake", [
        "route",
        "access",
        "settlement",
      ]),
      sourceRef("Aave Umbrella overview", "https://aave.com/help/umbrella/umbrella", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "Aave stkGHO token contract",
        "https://etherscan.io/address/0x4f827a63755855cdf3e8f3bcd20265c833f15033",
        ["capacity"],
      ),
      sourceRef(
        "Aave Umbrella StakeToken README",
        "https://github.com/aave-dao/aave-umbrella/blob/main/src/contracts/stakeToken/README.md",
        ["route", "fees"],
      ),
    ],
  }),
  "cgusd-cygnus-finance": defineReviewedQueueRedeemConfig(REVIEWED_QUEUE_REDEMPTION_AT, {
    outputAssets: ["usdc-circle"],
    settlementModel: "queued",
    reviewedAt: "2026-12-22",
    costModel: fixedFee(0, "The Base withdrawal queue charges no fee (getWithdrawFeeRate() is 0 and no fee collector is set); the Cygnus withdrawals FAQ still quotes 35 bps, and the owner can set up to 100 bps."),
    docs: [
      sourceRef(
        "Cygnus cgUSD redemption",
        "https://wiki.cygnus.finance/whitepaper/cygnus-omnichain-liquidity-validation-system-lvs/cygnus-lvs-integration/cgusd-v1/protocol-mechanics/redemption",
        ["route", "settlement", "capacity"],
      ),
      sourceRef(
        "Cygnus cgUSD withdrawals FAQ",
        "https://wiki.cygnus.finance/whitepaper/cygnus-omnichain-liquidity-validation-system-lvs/cygnus-lvs-integration/cgusd-v1/faq/withdrawals",
        ["route", "settlement", "fees", "capacity"],
      ),
      sourceRef(
        "Cygnus cgUSD mechanics",
        "https://wiki.cygnus.finance/whitepaper/cygnus-omnichain-liquidity-validation-system-lvs/cygnus-lvs-integration/cgusd-v1/token-and-contract/cgusd/how-it-works",
        ["capacity"],
      ),
    ],
  }),
  "uty-xsy": defineQueueRedeemConfig({
    outputAssets: ["usdc-circle"],
    settlementModel: "days",
    capacityModel: { kind: "unquantified" },
    costModel: fixedFee(0, "The verified Base UTY vault charges no redemption fee and pays USDC 1:1. Holders on other chains also pay bridge costs to reach Base. The vault is upgradeable, so a fee could be added."),
    reviewedAt: "2026-10-02",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      rationale:
        "The Base UTY vault identifies USDC and a current 604800-second minimum unlock delay, not a guaranteed completion deadline. Claiming still requires a funded on-chain USDC buffer; no executable same-notional capacity is established, and the zero vault fee does not bound the all-in cost for holders who must bridge to Base.",
      reviewedAt: "2026-10-02",
      docs: [
        sourceRef(
          "YieldPoint UTY Base redemption",
          "https://docs.yieldpoint.io/protocol/architecture/flows.md",
          ["route", "settlement"],
        ),
        sourceRef(
          "YieldPoint Base operations",
          "https://docs.yieldpoint.io/protocol/integration/base-operations.md",
          ["route", "settlement"],
        ),
      ],
    },
    docs: [
      sourceRef(
        "YieldPoint UTY Base redemption",
        "https://docs.yieldpoint.io/protocol/architecture/flows.md",
        ["route", "settlement"],
      ),
      sourceRef(
        "YieldPoint UTY deployed contracts",
        "https://docs.yieldpoint.io/protocol/architecture/contracts.md",
        ["route"],
      ),
      sourceRef(
        "XSY UTY peg-arbitrage docs",
        "https://xsy-1.gitbook.io/xsy-main/open-market-peg-arbitrage.md",
        ["route"],
      ),
      sourceRef("Verified Base UTY vault source", "https://sourcify.dev/server/v2/contract/8453/0xf2f6e1a62d3d1f0efb01c28e485f1dc8b173ce2b?fields=sources", ["fees"]),
      sourceRef("XSY UTY overview", "https://xsy-1.gitbook.io/xsy-main/unity-uty-overview.md", ["route"]),
      sourceRef("XSY Accountable dashboard", "https://accountable.xsy.fi/", ["capacity"]),
    ],
  }),
  "avusd-avant": defineReviewedQueueRedeemConfig(REVIEWED_QUEUE_REDEMPTION_AT, {
    outputAssets: ["usdc-circle"],
    accessModel: "issuer-api",
    holderEligibility: "any-holder",
    settlementModel: "days",
    costModel: documentedVariableFee(
      "Avant displayed a 0.05% (5 bps) fee on 2026-10-05. The fee can change. Avant asks holders to check the quote before confirming. Network gas is extra.", "documented-variable",
    ),
    docs: [
      sourceRef(
        "Avant withdrawing Base tokens",
        "https://docs.avant.capital/overview/using-avant-protocol/withdraw-base-tokens.md",
        ["route", "settlement", "fees", "capacity"],
      ),
      sourceRefRouteCapacity("Avant core tokens", "https://docs.avantprotocol.com/overview/core-tokens"),
      sourceRef("Avant avUSD redemption fee display (reviewed 2026-10-05)", "https://app.avantprotocol.com/products/avusd?product=avusd&action=redeem", ["fees"]),
      sourceRef("Avant Protocol Revenue & Fees (reviewed 2026-10-05)", "https://docs.avantprotocol.com/yield-strategies-and-revenue/protocol-revenue-and-fees.md", ["fees"]),
    ],
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The withdrawal guide's period of up to seven days depends on liquidity and other conditions. Settlement is automatic once Avant processes the request; the guide and governing terms do not establish an unconditional maximum to completed USDC receipt.",
      reviewedAt: "2026-12-23",
      docs: [
        sourceRef(
          "Avant withdrawing Base tokens (reviewed 2026-12-23)",
          "https://docs.avant.capital/overview/using-avant-protocol/withdraw-base-tokens.md",
          ["route", "settlement"],
        ),
        sourceRef(
          "Avant governing terms (reviewed 2026-12-23)",
          "https://docs.avantprotocol.com/legal-and-risk/terms-of-use.md",
          ["settlement"],
        ),
      ],
    },
  }),

  "yzusd-yuzu": defineReviewedQueueRedeemConfig(REVIEWED_QUEUE_REDEMPTION_AT, {
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdt-tether"],
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "Queued redemptions carried no fee on Plasma on 2026-10-03. The separate direct redemption fee of 30 bps does not apply to the queue. Administrators can change the fee. Gas is separate.",
    ),
    docs: [
      sourceRefRouteCapacityAccess("Yuzu Money documentation", "https://yuzu-money.gitbook.io/yuzu-money"),
      sourceRef("Yuzu Accountable dashboard", "https://yuzu.accountable.capital/", ["capacity"]),
      sourceRef(
        "Yuzu redemption contract verified source (Routescan, reviewed 2026-10-03)",
        "https://api.routescan.io/v2/network/mainnet/evm/9745/etherscan/api?module=contract&action=getsourcecode&address=0x8e02392855a51d9d5d18d71a7cfc731f56c68ea5",
        ["fees"],
      ),
    ],
  }),
  "usdat-saturn": defineQueueRedeemConfig({
    outputAssets: ["usdc-circle"],
    accessModel: "permissionless-onchain",
    holderEligibility: "unknown",
    settlementModel: "queued",
    capacityModel: { kind: "unquantified" },
    costModel: undisclosedReviewedFee(
      "Saturn shows the USDC payout before confirmation and rejects quotes costing more than the larger of 3 USDC or 0.05% of the USDat input. This limit excludes wallet gas. A quote does not guarantee that funds are available or that the trade will settle.",
    ),
    reviewedAt: "2026-10-09",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      reviewedAt: "2026-10-09",
      rationale: "The documented holder route does not require Saturn address whitelisting, but still depends on a validated M0 route, supported wallet and applicable eligibility restrictions. M0 OrderBook escrows USDat and approved solvers may fill orders partially. No completion maximum, funded same-notional USDC throughput or wallet-gas-inclusive cost bound is disclosed. Neither PYUSDx nor USDC in the MultiMint hub establishes those route facts.",
      docs: [
        sourceRef("Saturn USDat mint and redeem (reviewed 2026-10-09)", "https://saturncredit.gitbook.io/saturn-docs/solution/usdat-overview/mint-and-redeem.md", ["route", "access", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("Saturn USDat mint and redeem (reviewed 2026-10-09)", "https://saturncredit.gitbook.io/saturn-docs/solution/usdat-overview/mint-and-redeem.md", ["route", "access", "fees", "settlement"]),
      sourceRef("Saturn FAQ on mint and redeem costs (reviewed 2026-12-24)", "https://saturncredit.gitbook.io/saturn-docs/get-started/saturn-faqs", ["fees"]),
    ],
  }),
  "usdrif-rif": defineReviewedQueueRedeemConfig(REVIEWED_PHASE_4_COVERAGE_AT, {
    outputAssets: ["asset:rif"],
    outputAssetType: "mixed-collateral",
    reviewedAt: "2026-12-22",
    costModel: {
      ...documentedVariableFee(
        "RIF bucket USDRIF redemption charges a 0.20% protocol fee, plus a 0.10% vendor markup when a redemption names the marked-up vendor address (0.30% total), deducted from the RIF paid out; paying the protocol fee in MOC reduces that part by one third.",
        "documented-variable",
      ),
      feeBpsMax: 30,
    },
    docs: [
      sourceRef(
        "Legacy RIF On Chain USDRIF redemption docs",
        "https://docs.moneyonchain.com/rdoc-contract/integration-with-roc-platform/getting-rdocs/redeeming-rdocs",
        ["route", "settlement", "access"],
      ),
      sourceRefRouteCapacityFees("RIF On Chain FAQ", "https://wiki.rifonchain.com/frequently-asked-questions/web-app-faq"),
      sourceRef(
        "RIF On Chain system states",
        "https://docs.moneyonchain.com/rdoc-contract/rif-on-chain-platform/system-states",
        ["route", "capacity", "settlement"],
      ),
      sourceRef(
        "RIF bucket MocQueue verified implementation (reviewed 2026-10-07)",
        "https://rootstock.blockscout.com/api/v2/smart-contracts/0x8d7a31357ba29fecd3e6ce5b6110a2a28f619c97",
        ["route", "settlement"],
      ),
    ],
  }),
  "apyusd-apyx": defineReviewedQueueRedeemConfig("2026-12-22", {
    accessModel: "permissionless-onchain",
    settlementModel: "queued",
    executionModel: "rules-based-nav",
    outputAssets: ["apxusd-apyx"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "apyusd-unlock-receipt",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["apxusd-apyx"],
    },
    totalScoreCap: 65,
    costModel: {
      ...documentedVariableFee(
        "On 2026-12-22, apyUSD charged a 10 bps vault fee up front and issued a receipt for the apxUSD. Claims open after 3 days with an extra fee of up to 2.5%, which falls to zero after 20 days. Apyx can reset that extra fee to as much as 5%. Gas and redeeming apxUSD for cash are separate.",
        "formula",
      ),
      feeBpsMin: 10,
      feeBpsMax: 260,
    },
    v9RouteReviewTerms: {
      settlementDelaySec: 259_200,
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef(
          "apyUSD active vault, receipt pointer and unlocking fee (Ethereum block 26689196)",
          "https://eth.blockscout.com/address/0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A?tab=contract",
          ["route", "settlement"],
        ),
        sourceRef(
          "UnlockReceipt funded escrow, claim and fee curve (Ethereum block 26689196)",
          "https://eth.blockscout.com/address/0x9bf51f33955ec70f87c4b5c49441815589043237?tab=contract",
          ["route", "settlement"],
        ),
      ],
    },
    docs: [
      sourceRefFull("apyUSD overview", "https://docs.apyx.fi/product-overview/apyusd-overview"),
      sourceRef("Apyx smart contract addresses", "https://docs.apyx.fi/resources/smart-contract-addresses", ["route"]),
      sourceRefFull("apyUSD active vault source (implementation pinned at Ethereum block 26140624)", "https://eth.blockscout.com/address/0xfD616567EcC1607F61073951A1E822F7315bB112?tab=contract"),
      sourceRefFull("UnlockReceipt claim and bounded fee source (implementation pinned at Ethereum block 26140624)", "https://eth.blockscout.com/address/0x54F1c7fFe10bC392f08AE9432A7e21a6E86bB982?tab=contract"),
    ],
  }),
  "savusd-avant": erc4626ReserveTelemetryQueueConfig({
      reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
      settlementModel: "days",
      executionModel: "rules-based-nav",
      costModel: fixedFee(
        0,
        "Avant charges no fee to convert savUSD to avUSD. Avant's redemption fee applies only when avUSD is redeemed.",
      ),
      docs: [
        sourceRefFull(
          "Avant staking for savAssets",
          "https://docs.avantprotocol.com/overview/using-avant-protocol/staking-for-savassets.md",
        ),
        sourceRef(
          "Avant unstaking savAssets",
          "https://docs.avantprotocol.com/overview/using-avant-protocol/unstaking-savassets.md",
          ["settlement", "capacity"],
        ),
      ],
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The issuer documents a 24-hour savUSD-to-avUSD cooldown followed by a separate Withdraw transaction. Additional unstaking resets the combined timer; no unconditional maximum to completed avUSD receipt is published.",
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef(
          "Avant unstaking savAssets (reviewed 2026-10-09)",
          "https://docs.avantprotocol.com/overview/using-avant-protocol/unstaking-savassets.md",
          ["route", "settlement"],
        ),
      ],
    },
  }),
  "srusde-strata": defineQueueRedeemConfig({
    reviewedAt: "2026-10-07",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usde-ethena", "susde-ethena"] },
    accessModel: "permissionless-onchain",
    settlementModel: "queued",
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    unresolvedOutputAssetKeys: ["usde-ethena", "susde-ethena"],
    unresolvedOutputDisposition: "reviewed-external",
    totalScoreCap: 65,
    costModel: fixedFee(2.5, "Strata docs list a 2.5 bps senior redemption fee"),
    docs: [
      sourceRef("Strata srUSDe market", "https://docs.strata.markets/markets/ethena-usde/srusde", [
        "route",
        "access",
        "fees",
        "settlement",
      ]),
      sourceRef("Strata FAQ (reviewed 2026-10-07)", "https://docs.strata.markets/resources/faqs", ["route", "access", "fees", "settlement"]),
    ],
  }),

  "hbusdt-hyperbeat": defineReviewedQueueRedeemConfig("2026-12-23", {
    settlementModel: "queued",
    executionModel: "rules-based-nav",
    outputAssetType: "nav",
    unresolvedOutputAssetKeys: ["asset:hyperevm:masterusd"],
    unresolvedOutputDisposition: "reviewed-external",
    costModel: fixedFee(0, "Hyperbeat's withdrawal contract charged no instant-withdrawal fee when read on 2026-12-23; its admin can set one"),
    docs: [
      sourceRef("Hyperbeat retired products", "https://docs.hyperbeat.org/resources/retired-products", ["route"]),
      sourceRef("Hyperbeat WithdrawalQueueMultiAsset contract", "https://hyperevmscan.io/address/0xa5aaed97162dea2ddd1f33144bba94a12a4bc16c#code", ["route", "access", "fees", "settlement"]),
      sourceRef("Hyperbeat addresses", "https://docs.hyperbeat.org/resources/addresses", ["route"]),
    ],
  }),
  "busd0-usual": defineReviewedQueueRedeemConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
    settlementModel: "queued",
    costModel: fixedFee(
      0,
      "Verified Usd0PP code charges no fee on maturity redemption or on recombination with rt-bUSD0. Before maturity bUSD0 can also be redeemed 1:1 for USD0 without rt-bUSD0 by paying a governance-set USUAL fee (2.147 USUAL per bUSD0 on December 22, 2026)",
    ),
    v9RouteReviewTerms: {
      settlementModel: "queued",
      // On-chain Usd0PP.getEndTime() is fixed at 1844335800 (2028-06-11T11:30:00Z,
      // pinned at Ethereum block 26480750 on 2026-11-23T22:13:35Z, proxy
      // 0x35D8949372D46B7a3D5A56006AE77B215fc69bC0 -> impl 0x9F2BD21bF8012fce0D5845537c1DefF3a89BC85B).
      // Because settlementDelaySec holds a fixed duration in seconds rather than a
      // maturity timestamp, encode the conservative wait from 2026-11-23T00:00Z
      // (1795392000) to maturity (48,943,800s = 566.48d; >= the 565.55d wait
      // remaining at block 26480750 and strictly non-understating for any clock >=
      // reviewAdmissionClockSec(reviewedAt) = 2026-11-24T00:00Z). Any duration >
      // 604,800s (7d) lands in the worst settlementDelayBands tier (0.6 multiplier)
      // with settlementModel "queued" (score 20). The reviewed term expires at
      // reviewedAt + 365d = 2027-11-23T00:00Z. Capacity and cost gaps remain untouched.
      settlementDelaySec: 48_943_800,
      reviewedAt: "2026-11-23",
      docs: [
        sourceRef(
          "Usual bUSD0 fact sheet (June 11, 2028 maturity par redemption into USD0)",
          "https://docs.usual.money/resources-and-ecosystem/fact-sheets/usual-products/busd0",
          ["route", "settlement"],
        ),
        sourceRef(
          "Verified Usd0PP implementation on Sourcify (getEndTime = 1844335800, unwrap at maturity, Ethereum block 26480750)",
          "https://sourcify.dev/server/v2/contract/1/0x9F2BD21bF8012fce0D5845537c1DefF3a89BC85B?fields=all",
          ["route", "settlement"],
        ),
      ],
    },
    docs: [
      sourceRefFull("Usual bUSD0 docs", "https://docs.usual.money/usual-products/yield-products/usd-products/bond-usd0"),
      sourceRefFull(
        "Usual bUSD0 fact sheet",
        "https://docs.usual.money/resources-and-ecosystem/fact-sheets/usual-products/busd0",
      ),
    ],
  }),
  "mai-qidao": defineReviewedQueueRedeemConfig("2026-12-24", {
    holderEligibility: "any-holder",
    settlementModel: "days",
    executionModel: "deterministic-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "mai-base-psm-queue",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    costModel: fixedFee(30, "On 2026-12-24, each Base swap module charged 0.3% of the amount redeemed, with a $1 minimum. The owner can change both amounts. Pharos adds 1 bp for estimated gas costs."),
    v9RouteReviewTerms: {
      settlementDelaySec: 259_200,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("QiDao Peg Stability Module", "https://docs.mai.finance/docs/peg-stability-module", ["route", "access", "settlement"]),
        sourceRef("Verified Base Beefy PSM source: request, 3-day wait, claim", "https://basescan.org/address/0x83d41737d086033a9c3ace2f1ad9350d7d91cf02#code", ["route", "access", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("QiDao Peg Stability Module", "https://docs.mai.finance/docs/peg-stability-module", ["route", "access", "settlement"]),
      sourceRef("QiDao contract registry", "https://docs.mai.finance/docs/functions/smart-contract-addresses", ["route"]),
      sourceRef("Verified Base Beefy PSM source", "https://basescan.org/address/0x83d41737d086033a9c3ace2f1ad9350d7d91cf02#code", ["route", "capacity", "access", "fees", "settlement"]),
      sourceRef("Verified Base Morpho PSM source", "https://basescan.org/address/0x88960e693CE3bd88e8b46450097aB9Ec25b6cd4C#code", ["route", "capacity", "access", "fees", "settlement"]),
    ],
  }),
  "usdm-monetrix": defineQueueRedeemConfig({
    settlementModel: "days",
    executionModel: "deterministic-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "monetrix-funded-queue",
      capacityUse: "diagnostic-only",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    reviewedAt: "2026-10-10",
    costModel: fixedFee(
      0,
      "The Monetrix vault pays 1 USDC per USDM with no protocol fee and network gas separate. Payout depends on the funds available in escrow, and completion time can vary.",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement"],
      reviewedAt: "2026-10-10",
      rationale: "Request acceptance records an escrow obligation, not funded completion. Verified payout code transfers the full principal without a protocol fee deduction, but the mutable cooldown is a request-local minimum and escrow can be underfunded; no new-holder throughput or final-payout maximum is established.",
      docs: [
        sourceRef("Monetrix redeem guide (reviewed 2026-10-10)", "https://doc.monetrix.xyz/guide/getting-started/redeem.md", ["route", "access", "settlement"]),
        sourceRef("Verified MonetrixVault implementation (reviewed 2026-10-10)", "https://sourcify.dev/server/v2/contract/999/0x08F69C88C47ef1C5274fc11bfE350561252c77F2?fields=sources,abi,compilation", ["route", "access", "fees", "settlement"]),
        sourceRef("Verified RedeemEscrow payOut implementation (reviewed 2026-10-10)", "https://hyperevmscan.io/address/0x17100f8cafd727550bb32e6f1496d463da6d978f#code", ["route", "fees", "settlement"]),
      ],
    },
    routeExitCorrelation: "same-protocol-liquidity",
    docs: [
      sourceRef("Redeem guide", "https://doc.monetrix.xyz/guide/getting-started/redeem.md", ["route", "settlement", "access"]),
      sourceRef("Verified MonetrixVault implementation (reviewed 2026-10-07)", "https://sourcify.dev/server/v2/contract/999/0x08F69C88C47ef1C5274fc11bfE350561252c77F2?fields=sources,abi,compilation", ["route", "access", "fees", "settlement"]),
      sourceRef("Mint guide", "https://doc.monetrix.xyz/guide/getting-started/mint.md", ["route", "access"]),
      sourceRef("Delta-neutral strategy", "https://doc.monetrix.xyz/how-it-works/delta-neutral-strategy.md", ["route"]),
      sourceRef("FAQ", "https://doc.monetrix.xyz/guide/getting-started/faq.md", ["route", "settlement", "fees"]),
      sourceRef("Audits and contracts", "https://doc.monetrix.xyz/risk-and-security/audits-and-contracts.md", [
        "route",
        "access",
      ]),
    ],
  }),
  "usdv-delpho": defineQueueRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    settlementModel: "days",
    executionModel: "rules-based-nav",
    capacityModel: { kind: "unquantified" },
    costModel: {
      ...documentedVariableFee(
        "Queued redemptions for USDC or USDT0 cost 0.20%. The separate HYPE/kHYPE market pays kHYPE or WHYPE and charges 0.50%. The USDC peg stability module charges 25 bps separately from these markets.",
        "formula",
      ),
      feeBpsMin: 20,
      feeBpsMax: 50,
    },
    v9RouteReviewTerms: {
      settlementModel: "days",
      settlementDelaySec: 172_800,
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef("Delpho redemptions and the peg documentation", "https://delpho.gitbook.io/delpho-docs/how-delpho-works/redemptions-and-the-peg", ["route", "settlement"]),
        sourceRef("Delpho parameters documentation", "https://delpho.gitbook.io/delpho-docs/parameters", ["settlement", "fees"]),
      ],
    },
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Delpho redemptions and the peg documentation", "https://delpho.gitbook.io/delpho-docs/how-delpho-works/redemptions-and-the-peg", [
        "route",
        "access",
        "fees",
        "settlement",
      ]),
      sourceRef("Delpho parameters documentation", "https://delpho.gitbook.io/delpho-docs/parameters", [
        "capacity",
        "fees",
        "settlement",
      ]),
    ],
  }),
  "rcusd-r25": defineQueueRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "queued",
    executionModel: "deterministic-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-full", confidence: "documented-bound" },
    reviewedAt: "2026-12-23",
    costModel: fixedFee(0, "R25's Sui vault redeems rcUSD for USDC 1:1 with no fee for approved accounts. Sui gas is extra."),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement"],
      rationale: "R25's Sui whitelist vault redeems rcUSD 1:1 for USDC with no deducted fee. Payout is instant within a per-wallet daily allowance (10,000 rcUSD on 2026-12-23), the vault-wide instant quota and the vault's USDC balance. Otherwise it issues a claim ticket that matures at 07:00 UTC the next day, or a day later for requests made at or after 07:00 UTC, and pays only if the vault is funded. The redemption agreement binds no payout deadline, and the vault holds a small fraction of supply.",
      reviewedAt: "2026-12-23",
      docs: [
        sourceRef("rcUSD redemption agreement, October 15 2025, sections 1.1-1.3 and 2.7", "https://r25-public.oss-cn-hongkong.aliyuncs.com/docs/3.%20rcUSD%20Redemption%20Agreement.pdf", ["route", "access", "settlement", "fees"]),
        sourceRef("R25 rcUSD whitelist vault on Sui (read 2026-12-23)", "https://suiscan.xyz/mainnet/object/0xa3e3a3b7d65a72aeb89f49547d770f0320e4fc3c61e03915c258f3efc489202c", ["route", "access", "settlement", "fees"]),
      ],
    },
    docs: [
      sourceRef("rcUSD redemption agreement on aggregate face value of delivered tokens (October 15 2025)", "https://r25-public.oss-cn-hongkong.aliyuncs.com/docs/3.%20rcUSD%20Redemption%20Agreement.pdf", ["route", "capacity", "access", "settlement", "fees"]),
      sourceRef("rcUSD purchase agreement, October 15 2025", "https://r25-public.oss-cn-hongkong.aliyuncs.com/docs/2.%20rcUSD%20Purchase%20Agreement.pdf", ["route", "access"]),
      sourceRef("R25 rcUSD whitelist vault on Sui (read 2026-12-23)", "https://suiscan.xyz/mainnet/object/0xa3e3a3b7d65a72aeb89f49547d770f0320e4fc3c61e03915c258f3efc489202c", ["route", "access", "settlement", "fees"]),
    ],
  }),
  "tbill-openeden": defineQueueRedeemConfig({
    ...documentedBoundSupplyFull("2026-11-27"),
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "days",
    outputAssetType: "stable-single",
    outputAssets: ["usdc-circle"],
    routeStatus: "open",
    costModel: {
      ...documentedVariableFee(
        "OpenEden TBILL docs publish a 5 bps transaction fee on subscriptions and redemptions (paid in USDC); the vault's on-chain fee manager charges 10 bps on either while the operator-set weekend flag is on (weekends and some holidays); annualized 35 bps TER accrues separately in NAV.",
        "documented-variable",
      ),
      feeBpsMin: 5,
      feeBpsMax: 10,
    },
    docs: [
      sourceRef("OpenEden TBILL Redemptions", "https://docs.openeden.com/tbill/redemptions", [
        "route",
        "capacity",
        "access",
        "settlement",
      ]),
      sourceRef("OpenEden TBILL Fees", "https://docs.openeden.com/tbill/fees", ["fees"]),
      sourceRef("OpenEden TBILL FAQ", "https://docs.openeden.com/tbill/faq", [
        "capacity",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef("OpenEden TBILL Investor Onboarding", "https://docs.openeden.com/tbill/investor-onboarding", [
        "access",
      ]),
    ],
  }),
};

const FINALIZED_QUEUE_REDEEM_BACKSTOP_REGISTRY = finalizeBackstopRegistry(
  defineRecordEntries(RAW_QUEUE_REDEEM_BACKSTOP_CONFIGS),
  [{ stablecoinIds: ["iusd-infinifi"], reviewedAt: REVIEWED_REMEDIATION_AT }],
);

export const QUEUE_REDEEM_BACKSTOP_ENTRIES = FINALIZED_QUEUE_REDEEM_BACKSTOP_REGISTRY.entries;
