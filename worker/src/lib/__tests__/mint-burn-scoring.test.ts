import { describe, it, expect } from "vitest";
import { emptyMintBurnClassificationTally, summarizeMintBurnClassification } from "@shared/lib/mint-burn-classification";
import {
  buildFlightToQualityCohorts,
  computeFlowIntensity,
  computeGaugeScore,
  detectFlightToQuality,
  detectFlightToQualityFromValuedNets,
  getFlightToQualityUnavailableReason,
  getGaugeBand,
  isGaugeBandRobustToWithheldWeight,
} from "../mint-burn-scoring";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { resolveTrackedContractConfig } from "@shared/lib/tracked-stablecoin-utils";
import {
  buildMintBurnScope,
  collectMintBurnBridgeValidationErrors,
  getMintBurnConfigsForStablecoin,
  MINT_BURN_BRIDGE_VALIDATION_ERRORS,
  MINT_BURN_CONFIGS,
  validateMintBurnBridgeDetection,
} from "../mint-burn-contracts";
import { MINT_BURN_CONFIG_SPECS } from "../mint-burn-contracts-data";
import { MINT_BURN_COVERED_COIN_IDS } from "../../cron/depeg-resolver/mint-burn-coverage";
import { getMintBurnConservationRuntimeEntry, requiresReviewedSupplyBurnProof } from "../mint-burn-conservation";
import { reviewedBurnFixture, reviewedFalseBurnEntries } from "./mint-burn-supply-proof.test-support";
import { projectMintBurnConservationRuntime } from "../../../../scripts/maintenance/generate-mint-burn-conservation-runtime";
import { makeReportCardsV9PartialCard, makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import {
  buildFlightToQualityClassificationFromV9Snapshot,
} from "../flight-to-quality-classification";
import { makeWorkerReportCardsV9Response, makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC, isSafetyScoreV9SnapshotFresh } from "../safety-score-v9/consumer-freshness";
import { ReportCardsV9CurrentResponseSchema } from "\@shared/types/report-cards-v9-current";
import { SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC } from "@shared/lib/cron-jobs";
import { getPublicSafetyScoreStatus } from "@shared/lib/public-health";

describe("computeFlowIntensity", () => {

  it.each([
    ["moderate redemptions", -3e7, 0, 2e8, 1e8, -25, 1],
    ["moderate minting", 6e7, 0, 2e8, 1e8, 50, 1],
    ["clamped redemptions", -1e12, 0, 1e8, 1e12, -100, undefined],
    ["clamped minting", 1e12, 0, 1e8, 1e12, 100, undefined],
    ["denominator floor", -500_000, 0, 100, 500_000, -25, undefined],
    ["equal baseline", 5e7, 5e7, 3e8, 1e8, 0, undefined],
    ["nonzero baseline", -1e7, 5e7, 3e8, 1e8, -33.33, 0],
  ] as const)("computes intensity for %s", (_name, currentDailyNet, baselineDailyNet, baselineDailyAbs, currentDailyAbs, expected, precision) => {
    const result = computeFlowIntensity({ currentDailyNet, baselineDailyNet, baselineDailyAbs, currentDailyAbs, dataAgeDays: 30 });
    if (precision === undefined) expect(result).toBe(expected);
    else expect(result).toBeCloseTo(expected, precision);
  });

  it("includes exactly seven days and $50K activity, but excludes either just below", () => {
    const input = { currentDailyNet: 50_000, baselineDailyNet: 0, baselineDailyAbs: 100, dataAgeDays: 7, currentDailyAbs: 50_000 };
    expect(computeFlowIntensity(input)).toBe(2.5);
    expect(computeFlowIntensity({ ...input, dataAgeDays: 6.999 })).toBeNull();
    expect(computeFlowIntensity({ ...input, currentDailyAbs: 49_999 })).toBeNull();
  });
});

describe("getGaugeBand", () => {

  it("pins inclusive lower-bound gauge assignments", () => {
    expect(getGaugeBand(-100)).toBe("CRISIS");
    expect(getGaugeBand(-70)).toBe("STRESS");
    expect(getGaugeBand(-40)).toBe("CAUTIOUS");
    expect(getGaugeBand(-10)).toBe("NEUTRAL");
    expect(getGaugeBand(10)).toBe("HEALTHY");
    expect(getGaugeBand(40)).toBe("CONFIDENT");
    expect(getGaugeBand(70)).toBe("SURGE");
    expect(getGaugeBand(100)).toBe("SURGE");
  });

  it("pins exclusive upper-bound gauge assignments", () => {
    expect(getGaugeBand(-70.000001)).toBe("CRISIS");
    expect(getGaugeBand(-40.000001)).toBe("STRESS");
    expect(getGaugeBand(-10.000001)).toBe("CAUTIOUS");
    expect(getGaugeBand(9.999999)).toBe("NEUTRAL");
    expect(getGaugeBand(39.999999)).toBe("HEALTHY");
    expect(getGaugeBand(69.999999)).toBe("CONFIDENT");
  });

  it("classifies finite out-of-range dust through the documented band table", () => {
    expect(getGaugeBand(-100.00000000000001)).toBe("CRISIS");
    expect(getGaugeBand(100.00000000000001)).toBe("SURGE");
  });
});

describe("computeGaugeScore", () => {

  it("skips coins with null intensity and computes from available data", () => {
    const result = computeGaugeScore([
      { intensity: 60, mcap: 1e11 },
      { intensity: null, mcap: 5e10 },
      { intensity: 40, mcap: 5e10 },
    ]);
    // 60 * (100B/150B) + 40 * (50B/150B) = 40 + 13.33 = 53.33
    expect(result).toBeCloseTo(53.33, 1);
  });

  it("returns null for eligible intensities with zero total market cap", () => {
    expect(computeGaugeScore([{ intensity: 40, mcap: 0 }])).toBeNull();
  });

  it("is unavailable for empty or all-null inputs but observes a zero gauge for a positive weight", () => {
    expect(computeGaugeScore([])).toBeNull();
    expect(computeGaugeScore([{ intensity: null, mcap: 1e9 }])).toBeNull();
    expect(computeGaugeScore([{ intensity: 0, mcap: 1e9 }])).toBe(0);
  });

  it("keeps an all-floor cohort in the CRISIS band despite floating-point dust", () => {
    const score = computeGaugeScore([
      { intensity: -100, mcap: 81_342_260_539.53171 },
      { intensity: -100, mcap: 88_757_351_636.8866 },
    ]);
    expect(score).toBeGreaterThanOrEqual(-100);
    expect(score).toBeLessThanOrEqual(100);
    expect(getGaugeBand(score!)).toBe("CRISIS");
  });

  it("counts only valid intensities that carry a positive admitted weight", () => {
    expect(computeGaugeScore([
      { intensity: 80, mcap: 0 },
      { intensity: 20, mcap: 1e9 },
      { intensity: null, mcap: 5e9 },
    ])).toBe(20);
  });
});

describe("isGaugeBandRobustToWithheldWeight", () => {
  // Score 37.5 (HEALTHY, [10, 40)): withheld weight w beside scored weight W can lift the
  // full-cohort score to (37.5W + 100w)/(W + w), which reaches the 40 edge exactly at w = W/24.
  it.each([
    ["just below the band edge", 25, 1, true],
    ["exactly at the band edge", 24, 1, false],
    ["no withheld weight", 1, 0, true],
    ["nothing scored", 0, 1, false],
  ])("%s", (_label, scoredMcapUsd, withheldMcapUsd, robust) => {
    expect(isGaugeBandRobustToWithheldWeight({ score: 37.5, scoredMcapUsd, withheldMcapUsd })).toBe(robust);
  });

  it("checks the downward edge and stays in range at the score bounds", () => {
    // Down: (12W − 100w)/(W + w) reaches 10 at w = 2W/110.
    expect(isGaugeBandRobustToWithheldWeight({ score: 12, scoredMcapUsd: 110, withheldMcapUsd: 1.9 })).toBe(true);
    expect(isGaugeBandRobustToWithheldWeight({ score: 12, scoredMcapUsd: 110, withheldMcapUsd: 2.1 })).toBe(false);
    expect(isGaugeBandRobustToWithheldWeight({ score: -100, scoredMcapUsd: 3e11, withheldMcapUsd: 1 })).toBe(true);
  });
});

describe("detectFlightToQuality", () => {

  it("computes exact intensity when both thresholds exceeded", () => {
    // intensity = min(100, abs(-2e8) / 1e9 * 100) = min(100, 20) = 20
    const result = detectFlightToQuality({
      safeNet24h: 3e8,
      riskyNet24h: -2e8,
    });
    expect(result).toEqual({ active: true, intensity: 20 });
  });

  it("caps intensity at 100 for extreme outflows", () => {
    const result = detectFlightToQuality({
      safeNet24h: 5e9,
      riskyNet24h: -2e9,
    });
    expect(result).toEqual({ active: true, intensity: 100 });
  });

  it("requires both flows to strictly exceed $100M", () => {
    expect(detectFlightToQuality({ safeNet24h: 1e8, riskyNet24h: -2e8 })).toEqual({ active: false, intensity: 0 });
    expect(detectFlightToQuality({ safeNet24h: 2e8, riskyNet24h: -1e8 })).toEqual({ active: false, intensity: 0 });
  });
});

describe("detectFlightToQualityFromValuedNets", () => {
  const complete = { mintCompleteness: "complete", burnCompleteness: "complete" } as const;
  const burnPartial = { mintCompleteness: "complete", burnCompleteness: "partial" } as const;
  const mintPartial = { mintCompleteness: "partial", burnCompleteness: "complete" } as const;

  it.each(["partial", "unknown"] as const)("withholds even an inactive FTQ verdict for %s classification", (state) => {
    const classification = summarizeMintBurnClassification({ ...emptyMintBurnClassificationTally(),
      unresolvedBurnEventCount: state === "partial" ? 1 : 0, unknownBurnHours: state === "unknown" ? 1 : 0 });
    const cohorts = { safe: [{ knownNetUsd: 0, valuation: complete, window24hComplete: true, classification }],
      risky: [{ knownNetUsd: 0, valuation: complete, window24hComplete: true }], unpublishedIds: [] };
    expect(detectFlightToQualityFromValuedNets(cohorts)).toBeNull();
    expect(getFlightToQualityUnavailableReason(cohorts)).toBe(classification.unavailableReason);
  });

  it("is exact when every classified coin has complete valuation", () => {
    expect(detectFlightToQualityFromValuedNets({
      safe: [{ knownNetUsd: 300_000_000, valuation: complete }],
      risky: [{ knownNetUsd: -600_000_000, valuation: complete }],
    })).toMatchObject({ active: true, exact: true, safeNet24h: 300_000_000, riskyNet24h: -600_000_000 });
  });

  it("keeps a proven-inactive verdict when missing valuation cannot activate it", () => {
    expect(detectFlightToQualityFromValuedNets({
      safe: [{ knownNetUsd: 500_000_000, valuation: complete }],
      risky: [{ knownNetUsd: -50_000_000, valuation: mintPartial }],
    })).toEqual({ active: false, intensity: 0, safeNet24h: 500_000_000, riskyNet24h: -50_000_000, exact: false });
  });

  it.each([null, 500_000_000])("returns unavailable for undecidable valuation or scope (%s)", (knownNetUsd) => {
    expect(detectFlightToQualityFromValuedNets({
      safe: [{ knownNetUsd: 500_000_000, valuation: complete }],
      risky: [{ knownNetUsd: -50_000_000, valuation: burnPartial }],
    })).toBeNull();
    expect(detectFlightToQualityFromValuedNets({
      safe: [{ knownNetUsd, valuation: complete, window24hComplete: knownNetUsd === null ? undefined : false }],
      risky: [{ knownNetUsd: -600_000_000, valuation: complete }],
    })).toBeNull();
  });
});

describe("buildFlightToQualityCohorts", () => {
  const complete = { mintCompleteness: "complete", burnCompleteness: "complete" } as const;
  const flows = new Map([
    ["usdc-circle", { knownNetUsd: 250_000_000, valuation: complete, window24hComplete: true }],
    ["dai-makerdao", { knownNetUsd: -150_000_000, valuation: complete, window24hComplete: true }],
  ]);
  const classification = {
    safeIds: new Set(["usdc-circle"]),
    riskyIds: new Set(["dai-makerdao", "swanusd-swan"]),
  };
  // swanUSD's only configured leg has no durable admission proof, so its flow is
  // outside the published scope: disclosed and excluded, never carried as a zero.
  const pendingAdmission = {
    legs: [
      { stablecoinId: "usdc-circle", status: "admitted" as const },
      { stablecoinId: "swanusd-swan", status: "pending-admission" as const },
    ],
  };

  it("excludes a classified coin pending admission, discloses it, and keeps the verdict", () => {
    const cohorts = buildFlightToQualityCohorts(classification, flows, pendingAdmission);
    expect(cohorts.risky.map((coin) => coin.knownNetUsd)).toEqual([-150_000_000]);
    expect(cohorts.excludedIds).toEqual(["swanusd-swan"]);
    expect(cohorts.unpublishedIds).toEqual([]);
    // The observed nets are decisive again: safe +$250M against risky -$150M.
    expect(detectFlightToQualityFromValuedNets(cohorts)).toMatchObject({
      active: true, intensity: 15, safeNet24h: 250_000_000, riskyNet24h: -150_000_000, exact: true,
    });
  });

  it("keeps a classified coin with no published flow and no pending leg unbounded", () => {
    const cohorts = buildFlightToQualityCohorts(classification, flows, null);
    expect(cohorts.excludedIds).toEqual([]);
    expect(cohorts.unpublishedIds).toEqual(["swanusd-swan"]);
    expect(detectFlightToQualityFromValuedNets(cohorts)).toBeNull();
  });

  it("excludes only pending admission, keeping a kill-switched coin unbounded", () => {
    const cohorts = buildFlightToQualityCohorts(classification, flows, {
      legs: [{ stablecoinId: "swanusd-swan", status: "disabled" as const }],
    });
    expect(cohorts.excludedIds).toEqual([]);
    expect(cohorts.unpublishedIds).toEqual(["swanusd-swan"]);
    expect(detectFlightToQualityFromValuedNets(cohorts)).toBeNull();
    expect(getFlightToQualityUnavailableReason(cohorts)).toBe("cohort-member-unpublished");
  });
});

describe("getFlightToQualityUnavailableReason", () => {
  const complete = { mintCompleteness: "complete", burnCompleteness: "complete" } as const;

  it.each([null, 250_000_000])("names an incomplete scan window instead of valuation (%s)", (knownNetUsd) => {
    expect(getFlightToQualityUnavailableReason({
      safe: [{ knownNetUsd, valuation: complete, window24hComplete: false }],
      risky: [{ knownNetUsd: -150_000_000, valuation: complete, window24hComplete: true }],
      unpublishedIds: [],
    })).toBe("flow-window-unavailable");
  });

  it("names a classified coin with no published flow", () => {
    expect(getFlightToQualityUnavailableReason({
      safe: [{ knownNetUsd: 250_000_000, valuation: complete, window24hComplete: true }],
      risky: [{ knownNetUsd: null, valuation: complete, window24hComplete: null }],
      unpublishedIds: ["swanusd-swan"],
    })).toBe("cohort-member-unpublished");
  });

  it("keeps valuation as the cause when every cohort member is published", () => {
    expect(getFlightToQualityUnavailableReason({
      safe: [{ knownNetUsd: 250_000_000, valuation: { mintCompleteness: "partial", burnCompleteness: "complete" }, window24hComplete: true }],
      risky: [{ knownNetUsd: -150_000_000, valuation: complete, window24hComplete: true }],
      unpublishedIds: [],
    })).toBe("valuation-incomplete");
  });
});

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO_ADDRESS_PADDED = "0x0000000000000000000000000000000000000000000000000000000000000000";
const EXPECTED_TRANSFER_EVENTS = [
      {
        signature: "Transfer(address,address,uint256)",
        topicHash: TRANSFER_TOPIC,
        direction: "mint",
        amountEncoding: "transfer-value",
        filterTopic: { index: 1, value: ZERO_ADDRESS_PADDED },
      },
      {
        signature: "Transfer(address,address,uint256)",
        topicHash: TRANSFER_TOPIC,
        direction: "burn",
        amountEncoding: "transfer-value",
        filterTopic: { index: 2, value: ZERO_ADDRESS_PADDED },
      },
    ];
const REMOVED_STABLECOIN_IDS = [
  "253",
  "uscc-legacy",
  "pht-pht",
  "wusd-worldwide",
  "bd-basedollar",
] as const;

describe("mint-burn-contracts removals", () => {
  it("does not track explicitly removed no-signal tokens", () => {
    for (const removedId of REMOVED_STABLECOIN_IDS) {
      expect(MINT_BURN_COVERED_COIN_IDS.has(removedId)).toBe(false);
    }
  });
});

describe("mint-burn-contracts configured scope", () => {
  it("exposes every configured issuance chain exactly once", () => {
    expect(buildMintBurnScope()).toEqual({
      chainIds: [...new Set(MINT_BURN_CONFIGS.map((config) => config.chain.chainId))],
      label: "Configured issuance chains",
    });
  });

  it("resolves tracked token identities from shared metadata unless explicitly overridden", () => {
    for (const config of MINT_BURN_CONFIGS) {
      const meta = TRACKED_META_BY_ID.get(config.stablecoinId);
      expect(meta, `missing tracked metadata for ${config.stablecoinId}`).toBeDefined();
      expect(config.symbol).toBe(meta!.symbol);

      const matchingDeployment = meta?.contracts?.find(
        (deployment) =>
          deployment.chain === config.chain.chainId
          && deployment.address.toLowerCase() === config.contractAddress.toLowerCase()
          && deployment.decimals === config.decimals,
      );
      if (matchingDeployment) continue;

      throw new Error(
        `expected ${config.stablecoinId} ${config.contractAddress} to be declared in shared metadata`,
      );
    }
  });
});

describe("mint-burn-contracts resolved specs", () => {
  it("preserves authored scan policy and infers the canonical transfer adapter for every spec", () => {
    expect(MINT_BURN_CONFIGS).toHaveLength(MINT_BURN_CONFIG_SPECS.length);
    for (const [index, spec] of MINT_BURN_CONFIG_SPECS.entries()) {
      const config = MINT_BURN_CONFIGS[index];
      const identity = resolveTrackedContractConfig(spec.stablecoinId, spec.chain.chainId, {
        source: spec.contractSource, addressOverride: spec.contractAddressOverride, decimalsOverride: spec.decimalsOverride,
      });
      expect(identity).not.toBeNull();
      expect(config, spec.stablecoinId).toMatchObject({
        symbol: identity!.stablecoin.symbol, contractAddress: identity!.contractAddress, decimals: identity!.decimals,
        stablecoinId: spec.stablecoinId, chain: spec.chain, dustThreshold: spec.dustThreshold,
        startBlock: spec.startBlock, events: spec.events, tier: spec.tier,
        startBlockSource: spec.startBlockSource ?? (spec.isDefaultStartBlock
          ? "default-coverage-floor-2026-03-24" : "reviewed-contract-specific"),
        startBlockConfidence: spec.startBlockConfidence ?? (spec.isDefaultStartBlock ? "low" : "high"),
      });
      if (!spec.events.some((event) => event.signature === "Transfer(address,address,uint256)")) {
        expect(config.adapterKind).toBe(spec.adapterKind ?? "custom-events");
      }
      if (spec.events.length === 2 && spec.events.every((event) => event.signature === "Transfer(address,address,uint256)")) {
        expect(config).toMatchObject({ adapterKind: "transfer-zero-address", events: EXPECTED_TRANSFER_EVENTS });
      }
    }
  });
});

describe("validateMintBurnBridgeDetection", () => {
  it("keeps checked-in bridge configs clean at module load", () => {
    expect(MINT_BURN_BRIDGE_VALIDATION_ERRORS).toEqual([]);
    expect(collectMintBurnBridgeValidationErrors(MINT_BURN_CONFIGS)).toEqual([]);
  });

  it("rejects malformed deployment identities, versions and route ids", () => {
    for (const config of MINT_BURN_CONFIGS.filter((entry) => entry.bridgeDetection)) {
      const detection = config.bridgeDetection!;
      expect(() => validateMintBurnBridgeDetection({ ...detection, tokenAddress: "0xnot-an-address" })).toThrow(/address/i);
      if (detection.protocol === "cctp") {
        expect(() => validateMintBurnBridgeDetection({ ...detection, deployments: [] })).toThrow(/version/i);
        expect(() => validateMintBurnBridgeDetection({ ...detection, deployments: [{ ...detection.deployments[0], tokenMinter: "bad" }] })).toThrow(/address/i);
      }
      if (detection.protocol === "layerzero-oft") {
        expect(() => validateMintBurnBridgeDetection({ ...detection, endpointId: 0 })).toThrow(/endpoint id/i);
        expect(() => validateMintBurnBridgeDetection({ ...detection, oappAddress: "bad" })).toThrow(/address/i);
      }
    }
    const base = MINT_BURN_CONFIGS.find((config) => config.bridgeDetection)!;
    expect(collectMintBurnBridgeValidationErrors([{ ...base, bridgeDetection: { ...base.bridgeDetection!, tokenAddress: "bad" } }]))
      .toEqual([`${base.chain.chainId}/${base.stablecoinId}: mint-burn bridge config: invalid address "bad" for protocol ${base.bridgeDetection!.protocol}`]);
  });
});

describe("BUIDL Ethereum supply scope", () => {
  it("tracks both registered Ethereum share-class tokens", () => {
    const configs = getMintBurnConfigsForStablecoin("buidl-blackrock");
    const registered = TRACKED_META_BY_ID.get("buidl-blackrock")!.contracts!
      .filter((contract) => contract.chain === "ethereum");
    expect(configs).toHaveLength(2);
    expect(configs.map((config) => config.contractAddress.toLowerCase()).sort())
      .toEqual(registered.map((contract) => contract.address.toLowerCase()).sort());

  });
});

describe("reviewed false-burn identity admission", () => {
  it("derives its complete guard set from the reviewed sidecar, not generic conservation support", () => {
    expect(reviewedFalseBurnEntries).toHaveLength(11);
    for (const entry of reviewedFalseBurnEntries) {
      const { config, source } = reviewedBurnFixture(entry.stablecoinId);
      expect(getMintBurnConfigsForStablecoin(entry.stablecoinId)
        .filter((item) => item.chain.chainId === entry.chainId), entry.stablecoinId).toHaveLength(1);
      expect(requiresReviewedSupplyBurnProof(config), entry.stablecoinId).toBe(true);
      const runtime = getMintBurnConservationRuntimeEntry(config)!;
      expect(runtime.supplyBurnProof).toEqual(entry.supplyBurnProof);
      expect(source.eventTopic ?? source.selector).toBeTruthy();
      const range = runtime.supplyBurnProof!.range;
      expect(range).toMatchObject({ law: "paired-supply-zero-transfers-v1",
        mintEvidence: entry.stablecoinId === "usyc-hashnote" ? "require-empty" : "source-only" });
      if (entry.identity?.proxy?.isProxy) {
        expect(range?.guard).toBeDefined();
        if (range?.guard?.status === "pinned") expect(range.guard.expected).toBe(entry.identity.proxy.implementation);
      } else expect(range?.guard).toBeUndefined();
      const project = (patch = {}) => projectMintBurnConservationRuntime({ version: 1, entries: [{ ...entry, ...patch }] });
      expect(project().entries[0]).toMatchObject({ disposition: "unsupported", supplyBurnProof: entry.supplyBurnProof });
      for (const [patch, reason] of [
        [{ unsupportedReason: "rebasing-supply-without-events" }, "reviewed zero-address Transfer family"],
        [{ supplyBurnProof: { range: { ...range, law: "unreviewed-law" } } }, "invalid law"],
        ...(entry.identity?.proxy?.isProxy ? [[{ supplyBurnProof: { range: { ...range, guard: undefined } } },
          "explicit implementation/delegate guard"] as const] : []),
      ] as const) expect(() => project(patch)).toThrow(reason);
      expect(requiresReviewedSupplyBurnProof({ ...config, decimals: config.decimals + 1 })).toBe(false);
      expect(requiresReviewedSupplyBurnProof({ ...config, contractAddress: "0x1111111111111111111111111111111111111111" })).toBe(false);
    }
    for (const config of MINT_BURN_CONFIGS) {
      const reason = getMintBurnConservationRuntimeEntry(config)?.unsupportedReason;
      if (!reason?.startsWith("zero-address-transfer-without-supply-change:")) {
        expect(requiresReviewedSupplyBurnProof(config), config.stablecoinId).toBe(false);
        expect(getMintBurnConservationRuntimeEntry(config)?.supplyBurnProof?.range, config.stablecoinId).toBeUndefined();
      }
    }
  });
});

describe("buildFlightToQualityClassificationFromV9Snapshot", () => {
  it("uses canonical V9 grade boundaries for safe classifications", () => {
    const risky = makeWorkerV9Card({ id: "usdt-tether", score: 40, grade: "D", qualityScore: 40 });
    risky.scoreTrace.adverseAttribution.items.push({
      source: "pillar-score", path: "pillar:backing:score", message: "Measured weak backing",
      responsibility: "measured-adverse",
    });
    const snapshot = makeWorkerReportCardsV9Response({
      updatedAt: Math.floor(Date.now() / 1000),
      cards: [
        makeWorkerV9Card({ id: "dai-makerdao", score: 50, grade: "C-" }),
        makeWorkerV9Card({ id: "meusd-mezo", score: 90, grade: "A+" }), // bridge spoke only
        makeWorkerV9Card({ id: "untracked-token", score: 90, grade: "A+" }),
        makeWorkerV9Card({ id: "usdc-circle", score: 65, grade: "B-" }),
        risky,
        makeWorkerV9Card({ id: "xauh-herculis", score: 90, grade: "A+" }),
      ],
    });
    ReportCardsV9CurrentResponseSchema.parse(snapshot);
    const result = buildFlightToQualityClassificationFromV9Snapshot(snapshot);

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("Expected canonical V9 classification");
    const { classification } = result;
    for (const id of ["xauh-herculis", "meusd-mezo"]) expect(MINT_BURN_COVERED_COIN_IDS.has(id)).toBe(false);
    expect(classification.safeIds).toEqual(new Set(["usdc-circle"]));
    expect(classification.riskyIds).toEqual(new Set(["usdt-tether"]));
    expect(result.classification.safetyScoreIdentity.model).toBe("v9");
  });

  it("includes rated partial cards but excludes pipeline gaps from both cohorts", () => {
    const snapshot = makeWorkerReportCardsV9Response({
      updatedAt: Math.floor(Date.now() / 1000),
      cards: [
        makeReportCardsV9PipelineGapCard(null, "B", { id: "dai-makerdao" }),
        makeReportCardsV9PartialCard("exit", "B", { id: "usdc-circle" }),
        makeReportCardsV9PipelineGapCard("control", "A", { id: "usdt-tether" }),
      ],
    });
    ReportCardsV9CurrentResponseSchema.parse(snapshot);
    const result = buildFlightToQualityClassificationFromV9Snapshot(snapshot);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("Expected available partial publication");
    expect(result.classification.safeIds).toEqual(new Set(["usdc-circle"]));
    expect(result.classification.riskyIds).toEqual(new Set());
  });


  it("rejects a non-active lifecycle before using its cohorts", () => {
    const snapshot = makeWorkerReportCardsV9Response({ updatedAt: Math.floor(Date.now() / 1000) });
    expect(buildFlightToQualityClassificationFromV9Snapshot(snapshot).kind).toBe("ok");
    // The current contract narrows lifecycle to "active"; a shadow publication can
    // only reach this consumer as untrusted upstream data.
    const shadowSnapshot = { ...snapshot, lifecycle: "shadow" } as unknown as typeof snapshot;
    expect(buildFlightToQualityClassificationFromV9Snapshot(
      shadowSnapshot,
    )).toEqual({ kind: "unavailable", reason: "lifecycle-not-approved" });
  });

  it("requires a complete current V9 snapshot", () => {
    const snapshot = makeWorkerReportCardsV9Response({
      cards: [makeWorkerV9Card()],
      updatedAt: Math.floor(Date.now() / 1000),
    });

    const result = buildFlightToQualityClassificationFromV9Snapshot(snapshot);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("Expected canonical V9 classification");
    expect(result.classification.safeIds).toEqual(new Set(["usdc-circle"]));

    expect(buildFlightToQualityClassificationFromV9Snapshot(
      { ...snapshot, completeness: { ...snapshot.completeness, expectedCount: 2 } },
    )).toEqual({ kind: "unavailable", reason: "source-contract-invalid" });

    expect(buildFlightToQualityClassificationFromV9Snapshot(
      {
        ...snapshot,
        publicationHealth: {
          ...snapshot.publicationHealth,
          status: "held",
          attemptedAtSec: snapshot.updatedAt + 1_800,
          heldSinceSec: snapshot.updatedAt + 1_800,
          reasons: [{ code: "dex-stale" }],
        },
      },
    )).toEqual({ kind: "unavailable", reason: "publication-held" });
  });

  it("fails closed for a stale current V9 snapshot", () => {
    const snapshot = makeWorkerReportCardsV9Response({
      updatedAt: Math.floor(Date.now() / 1000) - SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC - 1,
    });

    expect(buildFlightToQualityClassificationFromV9Snapshot(
      snapshot,
    )).toEqual({ kind: "unavailable", reason: "source-stale" });
  });
});

describe("Safety Score V9 consumer freshness", () => {
  const currentHealth = {
    schemaVersion: 2 as const,
    status: "current" as const,
    acceptedPublicationGenerationId: "v9:test",
    acceptedAtSec: 1_800_000_000,
    attemptedAtSec: 1_800_000_000,
    heldSinceSec: null,
    reasons: [],
  };

  it("allows exactly one missed producer refresh", () => {
    expect(SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC).toBe(60 * 60);
    expect(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC).toBe(
      2 * SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC,
    );
  });

  it("accepts the age boundary and rejects an older snapshot", () => {
    const nowSec = 1_800_000_000;

    expect(
      isSafetyScoreV9SnapshotFresh(
        {
          updatedAt: nowSec - SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
          publicationHealth: currentHealth,
        },
        nowSec,
      ),
    ).toBe(true);
    expect(
      isSafetyScoreV9SnapshotFresh(
        {
          updatedAt: nowSec - SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC - 1,
          publicationHealth: currentHealth,
        },
        nowSec,
      ),
    ).toBe(false);
  });

  it("rejects a nonfinite publication time under current health", () => {
    const nowSec = 1_800_000_000;
    expect(isSafetyScoreV9SnapshotFresh({
      updatedAt: Number.POSITIVE_INFINITY,
      publicationHealth: currentHealth,
    }, nowSec)).toBe(false);
    expect(isSafetyScoreV9SnapshotFresh({
      updatedAt: Number.NEGATIVE_INFINITY,
      publicationHealth: currentHealth,
    }, nowSec)).toBe(false);
    expect(isSafetyScoreV9SnapshotFresh({
      updatedAt: nowSec,
      publicationHealth: currentHealth,
    }, Number.NaN)).toBe(false);
  });

  it("accepts the present instant but rejects any future publication time", () => {
    const nowSec = 1_800_000_000;

    expect(
      isSafetyScoreV9SnapshotFresh({ updatedAt: nowSec, publicationHealth: currentHealth }, nowSec),
    ).toBe(true);
    expect(
      isSafetyScoreV9SnapshotFresh(
        { updatedAt: nowSec + 1, publicationHealth: currentHealth },
        nowSec,
      ),
    ).toBe(false);
  });

  it("treats a held snapshot as unavailable even when its accepted time is fresh", () => {
    const nowSec = 1_800_000_000;
    expect(
      isSafetyScoreV9SnapshotFresh(
        {
          updatedAt: nowSec,
          publicationHealth: {
            ...currentHealth,
            status: "held",
            heldSinceSec: nowSec,
            reasons: [{ code: "dex-stale" }],
          },
        },
        nowSec,
      ),
    ).toBe(false);
  });

  it("keeps the intentional held divergence: current-only rejects, public health tolerates", () => {
    const nowSec = 1_800_000_000;
    const held = {
      ...currentHealth, status: "held" as const, acceptedAtSec: nowSec - 60,
      attemptedAtSec: nowSec, heldSinceSec: nowSec - 30, reasons: [{ code: "dex-stale" as const }],
    };
    expect(isSafetyScoreV9SnapshotFresh({ updatedAt: nowSec - 60, publicationHealth: held }, nowSec)).toBe(false);
    expect(getPublicSafetyScoreStatus(held, nowSec)).toBe("healthy");
  });
});
