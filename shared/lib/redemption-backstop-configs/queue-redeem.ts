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
  REVIEWED_WRAPPER_WAVE_AT,
  REVIEWED_YIELD_COVERAGE_WAVE_AT,
} from "./review-dates";

const REVIEWED_QUEUE_REDEMPTION_AT = REVIEWED_FIRST_WAVE_AT;
const REVIEWED_WRAPPER_QUEUE_AT = REVIEWED_WRAPPER_WAVE_AT;
const REVIEWED_PHASE_4_COVERAGE_AT = "2026-05-10";

const {
  define: defineQueueRedeemConfig,
  reviewed: defineReviewedQueueRedeemConfig,
} = createRedemptionConfigBuilders(queueRedeemBase);

/** syrupUSDC and syrupUSDT share this 3-element docs[]; their cost/notes prose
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
  notes?: string[];
  v9RouteReviewTerms?: RedemptionBackstopConfig["v9RouteReviewTerms"];
  telemetrySubject: string;
  settlementConstraint: string;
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
    notes = [],
    v9RouteReviewTerms,
    telemetrySubject,
    settlementConstraint,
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
    notes: [
      ...notes,
      `Fresh ERC-4626 reserve telemetry reads ${telemetrySubject} as the current redeemable bound while ${settlementConstraint} still governs settlement; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model.`,
    ],
  });
}

const RAW_QUEUE_REDEEM_BACKSTOP_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "usdcx-movement": defineReviewedQueueRedeemConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
    outputAssets: ["usdc-circle"],
    executionModel: "opaque",
    settlementModel: "queued",
    // The reviewed note below keeps the xReserve escrow balance as collateral
    // evidence only: it does not establish a funded instant/atomic exit, so the
    // route stays unquantified rather than publishing that read as capacity.
    capacityModel: { kind: "unquantified" },
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    costModel: {
      ...documentedVariableFee(
        "Circle publishes destination-specific protocol, withdrawal gas and optional forwarding fees. The retained 2 bps and $2 figures cover only part of that schedule; forwarding can add $1.45 plus $0.50 and destination gas, while Movement execution gas is separate. They are not a complete all-in route ceiling", "documented-variable",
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
    notes: [
      "USDCx exits into tracked Circle USDC through the xReserve contract; final fiat redemption remains Circle's issuer route.",
      "The Ethereum balanceOfNativeCollateral(USDC, Movement domain 10005) read remains collateral evidence only. Exact releasable capacity, all-source accounting and an elapsed completion bound are unresolved; no funded instant or atomic USDC exit is certified.",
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
      "The exact Mellow FeeManager exposes the mutable redeemFeeD6 / 1e6 fee on async requests. The conditional sync rail additionally applies penaltyD6; observed zeros are snapshots, not permanent or all-in cost bounds. Gas and wallet charges remain separate.",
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
    notes: [
      "The direct producer observes the actual Mellow modular-vault queues, distinct from Ember eEARN; no ERC-4626 or nonexistent live-reserves adapter is required.",
      "USDC async queue 0x9e36a74fe278906a76e7615263e46a83fc40c47f locks holder shares and claim(receiver,timestamps) pays only funded processed batches belonging to the caller. Burn pause, global lockup and account blacklisting remain applicable.",
      "USDC sync queue 0xe0eee7e956a94bd00546d9ca07e5012f11a5059d requires a usable oracle report, liquidity and rolling-limit headroom. That rolling limit was set to zero at Ethereum block 26549340 (2026-12-03) and still read zero at block 26688780 (2026-12-22), so sync redemptions revert unless the limit is raised. Its maxAge=86400 is price staleness, not settlement; the API average 216000 seconds (60 hours) is not a maximum. No full-supply, zero-capacity, fixed fee or measured-unwind credit is inferred.",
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
    notes: [
      "Native Ethereum cooldown/unstake entrypoints are callable by any unblocked holder; the vault has no customer whitelist. This describes contract execution only: the terms exclude acquisition by EU, EEA and U.S. residents or entities with registered offices there, and permit staking suspension. Holder eligibility therefore remains issuer-discretionary. Bridged shares must return to Ethereum; parent trUSD repurchase is a separate KYC-approved discretionary rail.",
      "The seven-day cooldown observed at Ethereum block 26197398 (2026-10-15T10:44:47Z) is mutable up to 90 days, not a permanently fixed settlement SLA. The aggregate 1e18-share floor is not a holder-wide economic redemption minimum.",
      "The configured erc4626-single-asset reader measures fresh native idle trUSD, capped by current convertible share backing. Separate cooldown-silo assets already fund burned claims and are not additive available capacity for new requests. No static full-supply fallback is configured.",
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
    notes: ["Deposits are permissioned on chain; redemption requests are currently open to any holder, though the pool delegate and protocol admins can gate or remove them. Published interface jurisdiction restrictions apply, including exclusions for the United States and Australia. The configured erc4626-single-asset reader measures fresh idle USDG but does not infer FIFO allocation, funded processing throughput or queue completion from that balance. No holder minimum, 10% queue buffer, DEX capacity or static fallback is inferred, and the FAQ 30-day operational maximum is not treated as a guarantee because the risk disclosures state there is no guaranteed maximum withdrawal period."],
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
      "Native WithdrawalQueueERC721 request/process/claim fee is determined at processing, not submission: Regular/Elevated mode parameters and gas must be observed at the request notional; no permanent fee ceiling inferred from initial runbook values",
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
    notes: ["Native sUSDat requests escrow shares, operators process against available USDat, and the request owner claims USDat. Pauses and restrictions apply. Neither the runbook schedule nor idle assets establish funded request capacity or a final-completion SLA; this is not the USDat primary-market route."],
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
    notes: ["Native Ethereum StakedUSDx 0xeb892628d1e58bc475a6dcb7f5dbc4f591632aa4 burns shares on requestRedeem and reserves USDx inside the vault. A redemption-servicer must call serviceRedemptions before withdraw/redeem can claim. Read accountedAssets, pendingRedeemAssets and claimableRedeemAssets separately; there is no separate silo or instant ERC-4626 capacity proof."],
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
      notes: [
        "On-chain state pinned 2026-12-02 via Dwellir RPC (Ethereum block 26544304 0x89f1a44e00f7faf48c313c5cd4ee9adf27e81c97b037379e53111d942b4355d0 / 18:43:35Z, Optimism block 160319128 0x1d896516260e70b773b8d7c6801ba599d3f561354554113c2be4a9484a4738bb / 18:43:53Z, Arbitrum block 529534542 0xa79ee9fc1cbac7385455213705c22bfc5707cc21d9432836a86645425dcda73a / 18:44:01Z) and independently reproduced by Pharos on 2026-12-03 from an issuer-affiliated Alchemix contributor submission (t0rbik, Discussion #2219, PR #2501)",
        "V3 Transmuter rail (Ethereum 0x2584e8b0616b3e750492c9629a3b27679c410cb9; Optimism and Arbitrum 0x693b7594ae0633d9c5574d0da46a040f92f5b281; identical direct-deployment runtime bytecode, 3-of-7 Safe 1.3.0 admin on each chain, no pause switch on createRedemption/claimRedemption). Any holder escrows alUSD in the Transmuter and, as the position vests, claims MYT vault shares worth the vested alUSD at the vault's share price; the vested alUSD is burned at claim. The route is permissionless and needs no debt position",
        "The payout is chain-specific mixUSDC MYT shares from distinct Morpho VaultV2 contracts (Ethereum 0x9b44efca3e2a707b63dc00ce79d646e5e5d24ba5, Optimism 0xaf510a560744880410f0f65e3341a020fbc2ca41, Arbitrum 0xeba62b842081cef5a8184318dc5c4e4aaca9f651), not USDC. Converting MYT to USDC is a second step through the MYT vault and depends on its strategy liquidity, so the outputs are recorded as chain-qualified untracked receipts and not aliased to usdc-circle. Any bad-debt haircut is burned first; if a non-reverting Alchemist redemption supplies fewer MYT shares than the post-haircut claim, the post-haircut shortfall is returned as alUSD (a reverting downstream call reverts the entire claim)",
        "Nominal vesting terms for new positions at the 2026-12-02 blocks: about 120.8 days on Ethereum (870,000 blocks), 90 days on Optimism (3,888,000 blocks), and 152.2 days on Arbitrum (1,095,750 L1-clock blocks); two pre-existing positions opened under earlier longer settings still had up to ~157.5 days remaining at those blocks. A position can be claimed early for the vested share; the unvested alUSD is returned less the live exitFee",
        "New stakes must satisfy totalActiveLocked + amount <= depositCap and totalLocked + amount <= totalSyntheticsIssued. Room left at the 2026-12-02 blocks: Ethereum 49,816.13 alUSD (cap 2,700,000, active 2,650,183.87), Optimism 0 (cap 300,000, active 300,000.00), Arbitrum 10,064.80 (issuance 26,070.78, totalLocked 16,005.98; the cap of 36,043 is not the binding limit). These figures are context only; they move when the admin changes a cap, when stakes are created, claimed or poked, and when V3 issuance changes",
        "Legacy V2 Transmuters across Ethereum, Optimism, and Arbitrum report isPaused() false and hold zero underlying directly, while their shared V2 TransmuterBuffers (Ethereum 0x1eed2dbeb9fc23ab483f447f38f289ca15f79bac, Optimism 0xe99a9a717c60f9639b235ede422c27d60fbeb3b9, Arbitrum 0x00e33722ba54545667e76a18ce9d544130eeabcc) still hold small residual buffer balances (~21.8k across DAI/USDC/USDT/FRAX on Ethereum, ~19.9k on Optimism, ~0.8k on Arbitrum, alongside smaller totalBuffered amounts awaiting distribution). However, the deployed V2 Alchemist implementations unconditionally revert on harvest, repay, and liquidate following the April 2026 V3 migration, so V2 is deprecated with residual buffer balances only and no new collateral flow, and is retired from the modeled route",
        "As of 2026-12-02 Arbitrum V3 is being wound down under AIP-124; its Transmuter is included because it still holds 22 outstanding positions (totalLocked 16,005.98 alUSD, totalActiveLocked 15,995.98 alUSD)",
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
      notes: [
        "On-chain state pinned 2026-12-02 at Base block 65076908 (0x36199e45530418b718ec679b3b57c47f8a81c8cda39da5a645afd83701d19206 / 10:02:37Z), independently reproducing an issuer-affiliated Alchemix contributor submission (t0rbik, issue #2495, PR #2496).",
        "Verified Base Transmuter 0x5b1c7180c630d3b2b6782df70f43ae5ea80425ba (exact Sourcify match, solc 0.8.28, runtime Keccak 0xbe4a…42b08 — distinct compiler build from Eth/OP/Arb 0xa18f…889f with identical verified Transmuter.sol source; 3-of-7 Safe admin 0x24E9cbB9DdDa1247ae4b4eEEE3C569A2190ac401, no pause switch on createRedemption/claimRedemption). Nominal new-position term is 28 days (12,096,000 Base blocks at 200 ms).",
        "Payout is in Base mixUSDC MYT shares from Morpho VaultV2 0xb8befe5a6941ca4022a52042075ff269c3c67467 (recorded as chain-qualified untracked receipt asset:base:mixusdc), not USDC. The MYT-to-USDC vault exit is a separate hop that this route does not model.",
        "transmutationFee (0 bps at review) and exitFee (100 bps on unvested alUSDb) are both admin-mutable up to 10,000 bps and read live at claim. Bad debt in the Alchemist scales the transmuted amount down pro rata at claim; if a non-reverting Alchemist redemption supplies fewer MYT shares than the post-haircut claim, the unpaid remainder is returned as alUSDb (a reverting downstream call reverts the entire claim).",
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
    costModel: fixedFee(0, "Tracked protocol metadata describes 1:1 mint/redeem against USDC with no fees"),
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
    notes: [
      "At Ethereum block 25899375 the DirectDepositor and AsyncRedeemer whitelists were disabled and both sanctions checks were enabled. The current on-chain route is permissionless for addresses that pass those checks, while the Risk Manager retains authority to re-enable either whitelist.",
      "The reviewed AsyncRedeemer sanctions-check implementation advances sequential request IDs and charges no redemption fee, but the Machine Terms provide no contractual queue priority and no perpetual zero-fee covenant.",
      "A DUSD buyback request is not a contractual redemption right, may remain unfilled indefinitely, and has only a 48-hour minimum finalization delay rather than a maximum settlement SLA.",
      "The access model records the currently executable contract path. Holder eligibility remains issuer-discretionary because the published Machine Terms retain Verified-User admission, suspension, and revocation, with no promised appeal SLA. U.S. persons and other Prohibited Persons or Jurisdictions are ineligible, and EU/EEA-originating transactions may be refused.",
      "Settlement is available only in Ethereum USDC after the operator frees accounting-token liquidity; there is no committed alternate settlement asset, and the operator may cease the Machine without notice.",
      "Fresh Makina route telemetry computes currently available queue liquidity as max(0, the Machine's idle Ethereum USDC minus the USDC liability of DUSD shares locked in the AsyncRedeemer). Because finalization is operator-batched and has no proven maximum completion bound, an open route is published as unproven settlement capacity rather than a measured zero-capacity exit. If the same-block onchain proof fails validation, the route remains missing-capacity rather than falling back to AUM, full supply, deployed positions, or a static ratio.",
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
    notes: [
      "Fresh live reserve metadata scores against Falcon's current stablecoin reserve bucket; redeemed assets are still credited only after the documented 7-day cooldown",
      "If the Falcon transparency API snapshot is unavailable or stale, the route is intentionally left unrated rather than falling back to a static heuristic buffer",
    ],
    v9RouteReviewTerms: {
      minRedeemUsd: 10_000,
      reviewedAt: "2026-10-20",
      docs: [
        sourceRef("Falcon redeem guide: minimum and account-credit cooldown, retrieved 2026-10-20", "https://docs.falcon.finance/resources/quick-app-guide/navigating-the-swap-tab/redeem.md", ["route", "access", "settlement"]),
        sourceRef("Falcon withdrawal guide: separate wallet withdrawal subject to a fee, retrieved 2026-10-20", "https://docs.falcon.finance/resources/quick-app-guide/navigating-the-transfer-tab/withdraw-assets.md", ["route", "fees", "settlement"]),
        sourceRef("Falcon FAQ: zero protocol-specific fee, passed-through gas and execution, retrieved 2026-10-20", "https://docs.falcon.finance/resources/frequently-asked-questions-faq.md", ["route", "fees", "access", "settlement"]),
        sourceRef("Falcon terms dated 11 August 2026: fee discretion and suspension, retrieved 2026-10-20", "https://docs.falcon.finance/resources/terms-of-use.md", ["route", "fees", "access", "settlement"]),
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
    notes: [
      "Maple docs describe onchain `requestRedeem` withdrawals entering FIFO queues processed as liquidity becomes available",
      "Settlement reviewed 2026-10-07: Maple's FAQ does publish a 30-day operational maximum, but the risk disclosure explicitly states there is no guaranteed maximum withdrawal period. FIFO processing depends on available liquidity; neither the FAQ wording nor the reported average establishes a completion SLA.",
      "Modeled route excludes secondary-market exits on Uniswap or Balancer and instead scores the documented protocol withdrawal rail",
    ],
    telemetrySubject: "the pool's idle USDC balance",
    settlementConstraint: "the FIFO queue",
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
    notes: [
      "Maple docs describe onchain `requestRedeem` withdrawals entering FIFO queues processed as liquidity becomes available",
      "Settlement sources accessed 2026-10-10 by Sol L34SyrupUSDT: the issuer FAQ explicitly applies a 30-day operational maximum to syrupUSDT, and the withdrawal guide says withdrawals could take up to 30 days. Risk disclosure section 2.3 nevertheless states there is no guaranteed maximum withdrawal period. The operational wording and reported average do not establish a binding completion SLA; FIFO processing remains liquidity-dependent.",
      "Modeled route excludes secondary-market exits and instead scores the documented protocol withdrawal rail",
    ],
    telemetrySubject: "the pool's idle USDT balance",
    settlementConstraint: "the FIFO queue",
  }),
  "reusd-re-protocol": defineQueueRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "dai-makerdao", "susde-ethena", "usde-ethena"],
    capacityModel: { kind: "unquantified" },
    reviewedAt: "2026-12-18",
    costModel: documentedVariableFee(
      "Instant redemption fee read onchain on Ethereum: 25 bps, raised from 6 bps on 21 December 2026. Issuer documentation still states 6 bps. Gas and third-party charges remain separate, leaving the all-in cost unbounded.",
      "formula",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement", "cost"],
      reviewedAt: "2026-12-18",
      rationale: "Instant redemptions are capped at 20% daily and 10% per wallet against each chain's reserve capacity high-water mark, with a maximum of $1,000,000 of reUSD value per transaction. Remaining allowances and spendable inventory require onchain verification. The pro rata queue has no guaranteed completion time and the protocol fee leaves total costs unknown.",
      docs: [
        sourceRefFull("Re Protocol about reUSD", "https://docs.re.xyz/products/about-reusd"),
        sourceRefFull("Re Protocol redemptions guide", "https://docs.re.xyz/minting-and-redemptions/redemptions"),
      ],
    },
    docs: [
      sourceRefFull("Re Protocol about reUSD", "https://docs.re.xyz/products/about-reusd"),
      sourceRefFull("Re Protocol redemptions guide", "https://docs.re.xyz/minting-and-redemptions/redemptions"),
    ],
    notes: [
      "Eligible KYC-approved holders can redeem instantly subject to available liquidity and chain, wallet and transaction limits. Aggregate vault balances do not establish executable capacity.",
      "The issuer describes a pro rata queue with no guaranteed payout date once the buffer falls below 1% of reUSD supply, but the contracts do not switch to it automatically: a protocol administrator must open the queue window, and none had been opened on Ethereum as of 23 December 2026.",
    ],
  }),
  "susdai-usd-ai": defineReviewedQueueRedeemConfig("2026-04-04", {
    costModel: documentedVariableFee(
      "sUSDai redemptions use conservative NAV while deposits use optimistic NAV; the dynamic forward-pricing spread varies with loan repayments rather than a fixed redemption fee, and no same-notional bound is evaluated",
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
    notes: [
      "Current route models sUSDai as an eventual queued exit back into USDai rather than as an immediate stablecoin redemption rail",
      "Issuer docs describe a limited instant-liquidity buffer, but Pharos does not assign a numeric immediate-capacity bound until a trustworthy public figure exists",
      "FIFO window-end processing requires STRATEGY_ADMIN_ROLE and sufficient USDai; the Terms disclaim a guaranteed redemption date. Queue acceptance and the illustrative 30-day window do not establish funded completion.",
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
    notes: [
      "asUSDF is the yield-bearing asToken wrapper over USDF; withdrawals return USDF after the documented T+1 hour / two-hour waiting period.",
      "Downstream par-exit quality then depends on USDF's own USDT redemption route.",
      "Capacity correction researched 2026-10-20: no 50% strategy-buffer bound is published in the cited issuer sources; backing balances and documented waiting periods do not prove executable withdrawal capacity.",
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
    notes: [
      "The March 27, 2026 redemption guide describes bulk settlement in the next NAV cycle, normally 3-6 days. On chain, no Unit NAV has been posted since November 6, 2026 (checked December 22, 2026), so requests made since November 3, 2026 cannot be claimed, and the vault held about 570 USD1 to pay claims.",
      "Requested shares remain visible but unusable while pending. After two further NAV postings the holder claims with withdraw(), which burns the shares and pays USD1 at the Unit NAV first posted after the request. The request-screen USD1 amount is an estimate, not a fixed payout quote.",
      "The guide discloses 35% management/performance fees separately from withdrawal fees and a non-exhaustive, mutable geographical exclusion list. No unrestricted access, committed full-supply capacity, or measured stress-notional unwind is inferred.",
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
    notes: [
      "Standard exit: SavingFxUSD.requestRedeem burns fxSAVE, withdraws the matching fxSP from the Convex staking proxy and calls fxSP.requestRedeem through the holder's LockedFxSaveProxy; claim() then calls fxSP.redeem once unlockAt passes. Both steps are permissionless for the share owner, with no pause or allowlist in either verified implementation.",
      "The vault holds no idle fxSP: deposits are staked via the Convex staking proxy and released on demand by requestRedeem/redeem, so idle balance is not the redeemable bound. fxSP pays every exit pro rata from its fxUSD and USDC holdings.",
      "At Ethereum block 26260244 (2026-10-24T04:54:59Z), fxSAVE implementation 0xe4031e271809d20074e4bef1caeefec5f710e8a6 held 0 idle fxSP and 70,450,973 fxSP in gauge 0xed92dde3214c24ae04f5f96927e3be8f8dbc3289 via Convex vault 0x4bfc5292da18e32ed2354350e07e417ce4796f9c (equal to totalAssets); fxSP implementation 0x9cfefd90d4c8428d4cbac9baaa6d52c6ba7897f9 held 70,492,049 fxUSD and 2,715,984 USDC against identical totalYieldToken/totalStableToken accounting, with redeemCoolDownPeriod 3600 s.",
      "The optional atomic exit (router instantRedeemFromFxSave, or redeem to fxSP then fxSP.instantRedeem) is not the modeled route: it charges instantRedeemFeeRatio on both legs, 1e16 (1%) at block 26260244, bounded on-chain by MAX_INSTANT_REDEEM_FEE 5e16 (5%), plus any converter swap cost.",
      "redeemCoolDownPeriod is admin-settable up to 7 days and fixes unlockAt when a request is made; re-review the same-day settlement label if the live cooldown exceeds one day.",
    ],
    telemetrySubject: "the vault's full fxSP backing released on demand from its Convex staking position",
    settlementConstraint: "the live fxSP redeemCoolDownPeriod() value published by reserve sync",
  }),
  "susde-ethena": erc4626ReserveTelemetryQueueConfig({
    reviewedAt: REVIEWED_WRAPPER_QUEUE_AT,
    accessModel: "permissionless-onchain",
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "Ethena staking docs and StakedUSDeV2 contract describe unstaking as burning sUSDe for proportionate USDe, after any cooldown in force (zero since 26 November 2026), with no protocol redemption fee",
    ),
    docs: [
      sourceRef("Ethena staking docs", "https://docs.ethena.fi/solution-design/staking-usde", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "Ethena staking key functions",
        "https://docs.ethena.fi/solution-design/staking-usde/staking-key-functions",
        ["route", "access", "settlement"],
      ),
      sourceRef(
        "Ethena StakedUSDeV2 contract",
        "https://github.com/ethena-labs/code4arena-contest/blob/main/protocols/USDe/contracts/StakedUSDeV2.sol",
        ["route", "fees"],
      ),
      sourceRef("Ethena key addresses", "https://docs.ethena.fi/solution-design/key-addresses", ["route"]),
    ],
    notes: [
      "With a nonzero cooldown, sUSDe burns immediately into a claim on underlying USDe that the user can withdraw only after the cooldown window has elapsed; when cooldownDuration() is zero, StakedUSDeV2 disables the cooldown path and eligible holders redeem sUSDe directly for USDe through ERC-4626 withdraw or redeem",
      "The staking contract has no holder allowlist, so any address can redeem unless Ethena has fully restricted it. A soft restriction blocks new deposits only.",
    ],
    telemetrySubject: "the staking contract's USDe holdings",
    settlementConstraint: "the live cooldownDuration() value published by reserve sync (rather than a fixed 7-day assumption)",
  }),
  "syusd-aegis": erc4626ReserveTelemetryQueueConfig({
      reviewedAt: "2026-12-22",
      settlementModel: "days",
      costModel: fixedFee(0, "The 7-day cooldown exit charges no protocol fee; on Ethereum, instant withdraw or redeem charges a 50-basis-point fee (on-chain read 2026-12-22; Aegis docs state 0% protocol fee)"),
      docs: [
        sourceRef("Aegis sYUSD docs", "https://docs.aegis.im/tokens/syusd-yield-bearing-token", [
          "route",
          "capacity",
          "fees",
          "settlement",
        ]),
        sourceRef("Aegis smart contracts", "https://docs.aegis.im/smart-contracts", ["route"]),
        sourceRef("Verified Ethereum sYUSD source", "https://sourcify.dev/server/v2/contract/1/0xb0c63bb1667b6e9215aee562af2957739b2676fe?fields=sources", ["route", "fees", "settlement"]),
      ],
      notes: [
        "sYUSD exits through a documented 7-day cooldown back into YUSD at the live staking-vault exchange rate",
        "The wrapper queue is distinct from YUSD's own primary-market redemption path. The Ethereum contract also offers an instant, fee-bearing YUSD exit from vault holdings, which this queue route does not score",
      ],
      telemetrySubject: "the staking vault's YUSD holdings",
      settlementConstraint: "the cooldown",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The seven-day cooldown establishes withdrawal eligibility, not a sourced maximum to completed receipt of YUSD for this exact request.",
      reviewedAt: "2026-08-24",
      docs: [
        sourceRef(
          "sYUSD Ethereum contract read at block 25825927",
          "https://etherscan.io/address/0xfe0ccc9942e98c963fe6b4e5194eb6e3baa4cb64",
          ["route"],
        ),
      ],
    },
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
      "The canonical Ethereum wiTRY cooldownShares/unstake path withdraws the full assets from the silo with no protocol exit fee. Fast redeem skips the cooldown and is open to any wiTRY holder through the instant redeem forwarder 0x1311052a008bf737ca3d0ce749a5cf8703a7ab8f, but on Ethereum the receiver must be whitelisted for iTRY. Its fee is set by the Brix admin up to 2000 bps and was 0 bps on 2026-12-22. Gas and cross-chain transport are separate.",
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
    notes: [
      "Canonical Ethereum cooldownShares/unstake releases iTRY subject to the request-specific cooldownEnd and sender/receiver restrictions. At reviewed block 26122489 cooldownDuration was 300 seconds and MAX_COOLDOWN_DURATION is 90 days; neither is an unconditional final USD completion SLA. A new cooldown resets the accumulated request deadline.",
      "Fast redeem through the instant redeem forwarder 0x1311052a008bf737ca3d0ce749a5cf8703a7ab8f pays iTRY in the same transaction, without the cooldown, while the Brix admin keeps it enabled. On Ethereum the receiver must be whitelisted for iTRY. cooldownShares/unstake remains the fallback path.",
      "iTRY redemption is whitelist-gated. On 2026-12-22 the Fast Access Vault was empty with a zero target. In that state a redemption burns iTRY onchain and emits a custodian transfer request, so payment depends on the custodian rather than the contract. The empty vault does not establish exhaustion of other issuer resources.",
      "The tracked iTRY payout is TRY-denominated. USD capacity requires a same-path valuation and executable liquidity.",
      "The whitelist applies to iTRY on Ethereum. On MegaETH, iTRY was open to any address that is not blacklisted on 2026-12-23.",
      "MegaETH redemption additionally requires the Ethereum composer and return bridge; canonical cooldown release does not bound cross-chain completion.",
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
    notes: [
      "stkGHO exits through Aave Umbrella's cooldown and withdrawal-window flow back into GHO rather than through an immediate public stablecoin buffer",
      "Staked assets remain slashable during cooldown, so the route is modeled as queued eventual redeemability and not as live direct redemption capacity",
    ],
    telemetrySubject: "the staking contract's idle GHO-denominated holdings",
    settlementConstraint: "the cooldown and withdrawal window",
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
    notes: [
      "Cygnus docs describe a request-and-claim withdrawal queue represented by NFTs, with normal completion in 5-7 days and no published min/max withdrawal size. On chain, requests are finalized only when an oracle report is posted; the last report was on 2026-10-05 and requests made since then were still pending on 2026-12-22.",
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
    notes: [
      "Output re-reviewed 2026-10-02: current YieldPoint documentation and the Base UTY vault's asset() identify Base USDC (0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) as the payout asset. UTY-to-USDC redemption is Base-only; spoke holders must bridge UTY to Base before requesting redemption.",
      "The current getBondingPeriod() is 604800 seconds (7 days), establishing the async request's minimum unlock delay, not a guaranteed completion SLA. redeemById pays from the on-chain USDC buffer; current executable capacity remains unverified; the verified vault code charges no redemption fee. The small-amount instant extension does not establish a same-notional stress exit.",
      "Capacity is unquantified: at Base block 74127468 (2026-12-23) the vault held about 1,242 USDC above pending requests, the instant path was off, and redemptions wait seven days for the operator to fund them. Current asset and hedge composition is not itemized.",
    ],
  }),
  "avusd-avant": defineReviewedQueueRedeemConfig(REVIEWED_QUEUE_REDEMPTION_AT, {
    outputAssets: ["usdc-circle"],
    accessModel: "issuer-api",
    holderEligibility: "any-holder",
    settlementModel: "days",
    costModel: documentedVariableFee(
      "Avant's avUSD redemption interface displayed a 0.05% (5 bps) redemption fee when reviewed 2026-10-05. The fee docs require checking the current frontend quote before confirmation. This is an observed issuer fee, not a perpetual ceiling or fixed all-in cost; request applicability, current fee and network gas still require producer observation.", "documented-variable",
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
    notes: [
      "Avant documents avUSD redemption into USDC through a signed request that Avant processes and settles automatically, often within hours and taking up to seven days depending on liquidity and other conditions; the avUSD must stay in the holder's wallet until then",
      "The conditional waiting period is not an independently proven maximum to completed same-notional output. V9 retains an explicit settlement gap",
    ],
  }),

  "yzusd-yuzu": defineReviewedQueueRedeemConfig(REVIEWED_QUEUE_REDEMPTION_AT, {
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdt-tether"],
    settlementModel: "days",
    costModel: fixedFee(
      0,
      "Queued redeem orders carry redeemOrderFeePpm()=0 at Plasma block 34126349 (2026-10-03); the separate direct-redeem fee (3000 ppm) does not apply to this queued route. The fee is role-mutable and gas is separate",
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
    notes: [
      "Yuzu documents primary minting and redemption for eligible KYC / AML-cleared investors; current model treats that rail as a reviewed queued exit rather than assuming continuously available public stablecoin liquidity",
    ],
  }),
  "usdat-saturn": defineQueueRedeemConfig({
    outputAssets: ["usdc-circle"],
    accessModel: "permissionless-onchain",
    holderEligibility: "unknown",
    settlementModel: "queued",
    capacityModel: { kind: "unquantified" },
    costModel: undisclosedReviewedFee(
      "Saturn displays the USDat-to-USDC output and route cost before confirmation and rejects quotes costing more than the larger of 3 USDC or 0.05% of the USDat input. This interface acceptance guard excludes wallet gas and does not prove a completed same-notional all-in cost or funded solver capacity.",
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
    notes: [
      "Primary minting and direct PYUSDx wrapping remain whitelisted flows. The separate Ethereum USDat-to-USDC holder route explicitly permits requests without Saturn address whitelisting; supported-wallet and jurisdiction eligibility are not an any-holder guarantee.",
      "M0 OrderBook escrows submitted USDat, approved solvers pay USDC and partial fills are possible. Secondary-market Curve swaps remain a separate exit. The quoted route-cost guard excludes wallet gas and does not restore executable capacity or final settlement bounds.",
    ],
  }),
  "usdnr-nerona": defineQueueRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssets: ["m-m0"],
    settlementModel: "days",
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      0,
      "Nerona's fee documentation states there are no mint or redeem fees on USDnr itself at the protocol level; the 1% instant fee and the four-day unwind apply to sUSDnr, not USDnr",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRef("Nerona redemptions", "https://docs.nerona.xyz/redemptions", ["route", "capacity", "settlement"]),
      sourceRef("Nerona fees and revenue", "https://docs.nerona.xyz/fees-revenue", ["fees"]),
    ],
    notes: [
      "Direct USDnr to M unwrap is limited to M0 SwapFacility M-swapper-role addresses, while any holder can swap USDnr 1:1 into wM through the SwapFacility with no issuer KYC gate, subject to pause and freeze controls; T-bill yield accrues to M0/Nerona rather than USDnr holders",
      "Fresh live reserve metadata reads the current M balance held by the USDnr extension as the directly redeemable bound and verifies the M0 SwapFacility path is not paused; if the live snapshot is unavailable, the route is left unrated instead of using a static supply heuristic",
      "Fee bounded 2026-08-12 at 0 bps for the modeled USDnr -> M leg, which is the leg this config scores. The docs' 0.01% figure is the Uniswap V3 pool tier on the separate downstream wM -> USDC corridor, so it is not a fee of the modeled route; a holder continuing to USDC pays it plus AMM slippage on top.",
      "Doc citations replaced 2026-08-12: the previously cited docs.nerona.finance host no longer resolves, and the current documentation lives at docs.nerona.xyz.",
    ],
  }),
  "usdh-hermetica": defineQueueRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    accessModel: "whitelisted-onchain",
    settlementModel: "days",
    capacityModel: { kind: "supply-ratio", ratio: 0.1, confidence: "heuristic", basis: "strategy-buffer" },
    costModel: undisclosedReviewedFee(
      "The documented approved-participant USDC/USDT redemption route has no published fixed or all-in same-notional fee bound. Generic platform fees may change. The deployed minting-otc-v1-1 source discloses configurable fee arithmetic for a BTC-address payout flow, not verified fee terms for this stablecoin payout rail.",
    ),
    reviewedAt: "2026-04-16",
    docs: [
      sourceRef("Hermetica", "https://hermetica.fi/", ["route"]),
      sourceRefRouteCapacityAccess("Hermetica documentation", "https://docs.hermetica.fi/"),
      sourceRef("Hermetica approved-participant stablecoin redemptions", "https://docs.hermetica.fi/usdh/how-it-works/mint", ["route", "access"]),
      sourceRef("Hermetica fee discretion, Terms of Service section 8.2", "https://docs.hermetica.fi/resources/legal/terms-of-service.md", ["fees"]),
      sourceRef("Exact deployed Hermetica OTC source; BTC-address payout is a distinct flow", "https://api.hiro.so/v2/contracts/source/SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG/minting-otc-v1-1", ["fees"]),
    ],
    notes: [
      "KYC-gated, whitelist-only mint and redeem on Stacks; backing is a mixed book of preferred shares, STRCx, unitemized Copper positions and a small USDC reserve, reported monthly",
      "The 10% ratio is a reviewed heuristic reflecting typical delta-neutral protocol cash buffers rather than a published Hermetica-specific figure",
      "On Stacks, whitelisted wallets redeem for USDCx in one transaction, paid from a reserve contract that held 8,547.88 USDCx on 2026-12-23. The contract's redemption fee was zero, and Hermetica can change it or set a price adjustment of up to 10% per wallet.",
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
    notes: [
      "Settlement review 2026-10-07: at Rootstock block 9304993 (2026-10-07T15:41:38Z), legacy MoCSettlement getters revert because the protocol migrated to V2; its old 90-day target is not a current USDRIF payout maximum.",
      "The RIF bucket queue 0x47f5014115d3bb29b20b5168ee75050d6f8c3bf1 at the same block uses implementation 0x8d7a31357ba29fecd3e6ce5b6110a2a28f619c97 and min/max operation waits of 1/6 blocks. These are execution-eligibility thresholds, not deadlines: guarded batch execution and failed operations leave final payout unbounded. Keyless pinned RPC: https://public-node.rsk.co.",
      "The RIF bucket flux capacitor limits redemption size: on 2026-12-22 (Rootstock block 9519451) mint and redeem volume shared a 2,000,000 RIF allowance that decays over 24 hours (about 72,000 USDRIF at that RIF price), and a larger single redemption reverts. Governance can change the limit. Redemption also reverts if bucket coverage is at or below the 2x protected threshold.",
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
        "At Ethereum block 26689196 (2026-12-22), apyUSD charges a 10 bps upfront vault fee and escrows apxUSD in UnlockReceipt; the receipt fee is bounded from 0 to 2.5%, with claims enabled after 259200 seconds and the fee reaching zero after 1728000 seconds. The 260 bps ceiling bounds protocol fees under this curve, not gas or a downstream apxUSD-to-fiat redemption; the contract lets the curve be reset to a receipt fee of up to 5%.",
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
    notes: [
      "The specialized observer bounds newly funded UnlockReceipts from currently idle apxUSD, excluding existing receipt escrow and vested yield. Owner claims begin after the current three-day minimum; the current zero receipt-fee target is 20 days. Governance curve changes also apply to existing receipts, with a hard 90-day maximum. This is queued, not atomic, and all-in gas and downstream apxUSD valuation remain unproven.",
      "Failed receipt guards or unavailable same-run apxUSD valuation leave direct capacity unavailable; generic asynchronous reserve idle cash is not a fallback.",
      "Any holder can redeem apyUSD for apxUSD through the queue; only deny-listed addresses are refused. Redeeming apxUSD itself with the issuer still needs approval.",
      "UnlockReceipt, which holds the apxUSD of pending redemptions, is upgradeable. On 2026-12-23 the 4-of-6 Apyx admin Safe could reassign its upgrade permission with no enforced delay, while the same change on the vault carries a three-day delay.",
    ],
  }),
  "savusd-avant": erc4626ReserveTelemetryQueueConfig({
      reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
      settlementModel: "days",
      executionModel: "rules-based-nav",
      costModel: fixedFee(
        0,
        "StakedAvUSDV2 ERC-4626 (0x06d47f3fb376649c3a9dafe069b3d6e35572219e) charges no exit fee: on-chain previewRedeem == convertToAssets, source shows a vesting-only adjustment; the Avant redemption 'fee' applies to the downstream avUSD leg",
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
      notes: [
        "The one-day cooldown is set by the vault admin, who can change it to any length up to 90 days and has repeatedly shortened it to 60 seconds for brief windows in December 2026. Holders cannot rely on the shorter wait.",
      ],
      telemetrySubject: "the staking vault's idle avUSD balance",
      settlementConstraint: "the one-day cooldown",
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
    notes: [
      "Strata's FAQ states that anyone can mint and redeem through the fully permissionless protocol, subject to jurisdiction compliance; the any-holder cohort does not waive those restrictions.",
      "Holder-selected sUSDe and USDe payouts are mutually exclusive, not a basket. Both currently settle in the redeeming transaction: the senior sUSDe cooldown is zero, and Ethena's sUSDe cooldown has been zero since 2026-11-26, so Strata redeems sUSDe for USDe directly. If Ethena restores a cooldown, the USDe payout returns to a request and claim flow.",
      "Separate output-bound executable observations must retain their shared Strata resources. The existing idle underlying telemetry is not a two-output basket quote and must not establish a branch's settlement or capacity.",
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
    notes: [
      "Since November 18, 2026 holders call instantWithdraw on Hyperbeat's WithdrawalQueueMultiAsset (0xa5aaed97162dea2ddd1f33144bba94a12a4bc16c, HyperEVM), which burns hbUSDT and pays Hyperbeat USD+ (masterUSD, 0x9065e3153b1393bb5f76520cdc1e08e49eb04b03) at the hbUSDT share rate. USD+ is then withdrawn to USDC through its own queue, so the route stays queued until USDC arrives and no maximum delay is documented.",
      "Queued hbUSDT requests are disabled and the earlier Midas redemption contract 0xC898a5cbDb81F260bd5306D9F9B9A893D0FdF042 is paused, so USDT0 is not a current output.",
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
    notes: [
      "Before June 11, 2028 (Usd0PP.getEndTime() = 1844335800, 2028-06-11T11:30:00Z), 1:1 redemption requires recombining bUSD0 with rt-bUSD0 or paying the USUAL fee; bUSD0-only redemption is modeled as documented-bound eventual capacity settling at maturity (48,943,800s from 2026-11-23T00:00Z)",
      "Secondary-market exits, the governance floor redemption (0.92 floor) and the USUAL-fee early exit are excluded from the modeled route",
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
      "Verified vault _claimRedeemTo burns the requested USDM amount and escrow payOut transfers that same USDC amount without a protocol fee deduction. Both assets have six decimals; protocol redemption fee is zero, with network gas separate. Vault and escrow implementations and reciprocal wiring were pinned at HyperEVM block 47935956 (2026-10-07T20:58:46Z), observed 2026-10-10T23:36:14.923Z via https://api-hyperliquid-mainnet-evm.n.dwellir.com. This is not a capacity or completion-time guarantee.",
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
    notes: [
      "USDM requestRedeem transfers USDM to the vault, records a 1:1 escrow obligation and stores request-specific cooldownEnd. claimRedeem burns the transferred USDM and calls escrow payOut after that request's cooldown; a later config change does not rewrite its stored cooldownEnd.",
      "HyperEVM block 47935956 (2026-10-07T20:58:46Z), observed 2026-10-07T21:00:18.938Z via https://api-hyperliquid-mainnet-evm.n.dwellir.com, records redeemCooldown() of 172800 seconds (two days), not the guide's three-day text. This mutable minimum is not a completion maximum.",
      "At that pinned block, escrow owed 46,899.380174 USDC but held 45,946.339767 USDC, a 953.040407 USDC shortfall. Fresh observer balances and obligations are diagnostics only: operator funding, existing requests and separate user/operator pause flags prevent a new-holder capacity or completion guarantee. No 10%-ratio fallback or blanket closed-route claim is inferred.",
      "A separate InstantRedeem contract (0xaa556b9755C249F9B6b98F89dd20C5D4997B8F32, implementation 0xf90624991d13ed3b66470d5a0babc7f78a7c4ae4) lets any holder exchange USDM for USDC atomically for a 30 bps fee (governor-adjustable up to 1,000 bps), minimum 100 USDM, only up to the USDC held in its buffer (3,002 USDC at HyperEVM block 54617993). It is a small buffer-limited shortcut, not capacity for the full supply.",
    ],
  }),
  "usdv-delpho": defineQueueRedeemConfig({
    outputAssetType: "mixed-collateral",
    outputAssets: ["asset:usdc", "asset:usdt"],
    settlementModel: "days",
    executionModel: "rules-based-nav",
    capacityModel: { kind: "unquantified" },
    costModel: {
      ...documentedVariableFee(
        "0.20% redemption fee for the Stablecoin market (USDC/USDT0) and 0.50% for the HYPE/kHYPE market; the separate 25 bps USDC PSM is outside this queued route.",
        "formula",
      ),
      feeBpsMin: 20,
      feeBpsMax: 50,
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
    notes: [
      "Any USDV holder may queue direct market redemptions on a 24-hour epoch cycle; requests in the final 12 hours of an epoch settle in the next epoch (up to ~48 hours).",
      "Per-24h caps apply (Stablecoin market: 5 to 50,000 USDV/tx, 150,000/wallet, 250,000 global; HYPE market: 100 to 10,000 USDV/tx, 50,000/wallet and global). A separate USDC PSM (25 bps) serves instant exits only up to its idle HyperEVM buffer (~$20.9K at the 2026-11-27 review).",
      "Redemption fills only against positions in the chosen market; the HYPE/kHYPE market had no borrowers at the 2026-12-22 check, so no WHYPE or kHYPE could be redeemed.",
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
    costModel: fixedFee(0, "R25's Sui whitelist vault burns rcUSD and releases USDC 1:1 with no deducted fee; Sui gas is not declared zero"),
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
    notes: [
      "Eligibility requires non-US status, permitted jurisdiction and issuer-satisfaction KYC. Token delivery must also satisfy the issuer. A transferee's token balance alone does not establish redemption access.",
      "Redemption executes on Sui: whitelisted wallets burn rcUSD in R25's vault contract for USDC 1:1, with no deducted fee. On 2026-12-23 the contract set no minimum and capped instant payout at 10,000 rcUSD per wallet per day; R25 can change both. Requests above the instant limits become a claim ticket that matures at 07:00 UTC on a later day.",
      "The purchase agreement states that tokens are not secured by issuer assets. Current reserves, staked rcUSDp TVL and total circulating rcUSD do not establish executable USDC capacity. The aggregate face value of eligible tenders supports eventual capacity.",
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
    notes: [
      "KYC-whitelisted accredited/professional investors redeem TBILL for USDC via the FIFO vault redemption queue (minimum 1 USDC), typically processed on the next U.S. business day at prevailing NAV net of the transaction fee (5 bps, or 10 bps while the vault's weekend flag is on).",
    ],
  }),
};

const FINALIZED_QUEUE_REDEEM_BACKSTOP_REGISTRY = finalizeBackstopRegistry(
  defineRecordEntries(RAW_QUEUE_REDEEM_BACKSTOP_CONFIGS),
  [{ stablecoinIds: ["iusd-infinifi"], reviewedAt: REVIEWED_REMEDIATION_AT }],
);

export const QUEUE_REDEEM_BACKSTOP_ENTRIES = FINALIZED_QUEUE_REDEEM_BACKSTOP_REGISTRY.entries;
