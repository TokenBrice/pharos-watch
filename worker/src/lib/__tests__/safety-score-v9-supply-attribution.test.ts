import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import {
  SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MAX_AGE_SEC,
  createSafetyScoreV9DeploymentSupplyCensusGeneration,
  writeSafetyScoreV9DeploymentSupplyCensusGeneration,
} from "../safety-score-v9/deployment-supply-census-store";
import type { SafetyScoreV9DeploymentSupplyCensus } from "@shared/types/safety-score-v9-deployment-supply-census";
import { chainRpcs, installSupplyObservationClock } from "./safety-score-v9-supply-observation.test-support";
import type { ReportCardsFixedInput } from "../report-cards-fixed-input";
import wmRiskReview from "@shared/data/stablecoins/domains/risk-review/wm-m0.json";
import type { BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";

const rpcMocks = vi.hoisted(() => ({
  centrifuge: vi.fn(),
  xaut: vi.fn(),
  wm: vi.fn(),
}));

vi.mock("../safety-score-v9/centrifuge-supply-observer", async (importOriginal) => ({
  ...await importOriginal<typeof import("../safety-score-v9/centrifuge-supply-observer")>(),
  observeCentrifugeReviewedDeploymentUnitPartitionAttempt: rpcMocks.centrifuge,
}));
vi.mock("../safety-score-v9/wm-supply-observer", async (importOriginal) => ({
  ...await importOriginal<typeof import("../safety-score-v9/wm-supply-observer")>(),
  observeWmReviewedDeploymentUnitPartitionAttempt: rpcMocks.wm,
}));
vi.mock("../safety-score-v9/xaut-supply-observer", async (importOriginal) => ({
  ...await importOriginal<typeof import("../safety-score-v9/xaut-supply-observer")>(),
  observeXautRepresentationGroupSupplyAttributionAttempt: rpcMocks.xaut,
}));

import { captureSafetyScoreV9SupplyAttribution as captureAttribution } from "../safety-score-v9/supply-attribution-capture";
import {
  hasAttributionClockSkew,
  isAttributionClockCurrent,
  isValidEvmBlockHash,
  isValidUint256String,
  resolveAttributionEvmRpcUrl,
  runBoundedAttributionProbe,
  validateAttributionObservation,
} from "../safety-score-v9/attribution-evidence-primitives";
import {
  safetyScoreV9SupplyAttributionExpectedAssetIds as expectedAssetIds,
  safetyScoreV9ChainRows as chainRows,
  safetyScoreV9ChainSupplyMaxAgeSec,
  safetyScoreV9ChainSupplyMaxAgeSecForSource as sourceMaxAge,
  safetyScoreV9ChainSupplyObservedAtSec as observedAt,
  safetyScoreV9ChainSupplySourceId,
  SAFETY_SCORE_V9_CHAIN_SUPPLY_LOCK_MINT_SOURCE_ID as LOCK_MINT_SOURCE,
  SAFETY_SCORE_V9_CHAIN_SUPPLY_REVIEWED_DEPLOYMENT_SOURCE_ID as DEPLOYMENT_SOURCE,
} from "../safety-score-v9/supply-attribution";
import type { SafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID as PROVIDER_SOURCE } from "@shared/types/safety-score-v9";
import { createSafetyScoreV9SupplyAttributionGeneration } from "../safety-score-v9/supply-attribution-generation";
import { buildSafetyScoreV9SupplyAdmission } from "../safety-score-v9/extension-supply";
import {
  deriveXautRepresentationGroupSupplyAttribution,
  XAUT_SUPPLY_ATTRIBUTION_CARRY_FORWARD_MAX_AGE_SEC,
  XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC,
} from "../safety-score-v9/xaut-supply-attribution-contract";
import { makeXautObservation } from "../../test-helpers/v9-fixed-input";
import { createSupplyAttributionPerformance, emitSupplyAttributionDiagnostic } from "../safety-score-v9/supply-attribution-diagnostics";
import { compactCronMetadataForPersistence } from "../cron-metadata-persistence";
const supplyReview = (...args: Parameters<typeof buildSafetyScoreV9SupplyAdmission>) => buildSafetyScoreV9SupplyAdmission(...args).review;

const supplyPolicy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
const XAUT_USD = 2_480_000_000;
const WM_USD = 87_020_618.58982982;
const CLOCK = 1_774_000_000;
const rejected = <T extends string>(reason: T) => `supply-attribution.admission.rejected-${reason}` as const;
const AGGREGATE_FALLBACK = "supply-attribution.fallback.aggregate-only";
installSupplyObservationClock(CLOCK);

type ChainRows = Record<string, { current: number }>;

function attributionInput(assets: Record<string, { circulating: Record<string, number>; rows?: ChainRows }>) {
  const activeAssetIds = Object.keys(assets);
  return {
    activeAssetIds, clockSec: CLOCK, sourceGeneration: "report-cards:v8:fixture",
    baseInputGenerationId: `report-cards-input:v1:${"a".repeat(64)}`, registryFingerprint: "a".repeat(64),
    chainCirculatingById: Object.fromEntries(activeAssetIds.map(id => [id, assets[id]!.rows ?? {}])),
    aggregateCirculatingById: Object.fromEntries(activeAssetIds.map(id => [id, {
      circulating: assets[id]!.circulating, observedAtSec: CLOCK,
    }])),
  } as unknown as ReportCardsFixedInput;
}

const xautAsset = (rows?: ChainRows) => ({ "xaut-tether": { circulating: { peggedGOLD: XAUT_USD }, rows } });
const xautFixedInput = (rows?: ChainRows) => attributionInput(xautAsset(rows));
const wmFixedInput = (includeXaut = false) => attributionInput({
  "wm-m0": { circulating: { peggedUSD: WM_USD } },
  ...(includeXaut ? xautAsset() : {}),
});

const unavailableAttempt = () => ({ status: "rejected", rejectionCode: "deployment-state-unavailable", failedRouteId: null });

function makePartitionAttempt(
  assetId: string,
  observedAtSec: number,
  deployments: { chainId: string; currentSupplyUsd: number }[] = [],
  captureStartedAtSec = CLOCK - 20,
) {
  return {
    status: "accepted" as const,
    attribution: {
      model: "reviewed-deployment-unit-partition-v1" as const,
      assetId, observedAtSec, captureStartedAtSec, captureEndedAtSec: observedAtSec,
      registryFingerprint: "a".repeat(64), routeInventoryDigest: "b".repeat(64), deployments,
    },
  };
}

const capture = (
  input: ReportCardsFixedInput,
  options?: Parameters<typeof captureAttribution>[3],
  signal?: AbortSignal,
) => captureAttribution(input, chainRpcs(), signal, options);

type Capture = Awaited<ReturnType<typeof capture>>;

function withCapture(input: ReportCardsFixedInput, result: Capture) {
  return { ...input, safetyScoreV9SupplyAttributionById: result.attributionById };
}

function expectSingleJournal(result: Capture, expected: Partial<Capture["journalRecords"][number]>) {
  expect(result.journalRecords).toHaveLength(1);
  expect(result.journalRecords[0]).toMatchObject(expected);
}

it("retains timings, EVM attempts, authenticated cursor and rejection diagnostics through compaction", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1_000);
    const performance = createSupplyAttributionPerformance();
    const original = chainRpcs();
    const observed = performance.withRpcDiagnostics(original)!;
    const [chainId, config] = [...observed][0]!;
    expect(observed).toBe(original);
    config.onRpcRequest?.({ providerOrigin: "https://other.example", method: "batch", rpcCalls: 99, signal: new AbortController().signal });
    vi.setSystemTime(1_100);
    performance.setPhase("pending-authentication");
    for (let i = 0; i < 5; i++) config.onRpcRequest?.({ providerOrigin: `https://rpc${i}.example`, method: "batch", rpcCalls: 4 });
    vi.setSystemTime(1_400);
    performance.setPhase("pending-history");
    emitSupplyAttributionDiagnostic(performance.recordDiagnostic, {
      observer: "ccip", sourceId: "fixture", laneId: "lane", beforeCursor: "100", afterCursor: "200", targetCursor: "300", persisted: true,
    });
    vi.setSystemTime(1_600);
    performance.finish();
    expect(original.get(chainId)?.onRpcRequest).toBeUndefined();
    expect(performance.data).toMatchObject({
      elapsedMs: 600, evmRpcRequests: 5, evmRpcCalls: 20, unlistedProviderRequests: 2,
      phaseElapsedMs: { observation: 100, "pending-authentication": 300, "pending-history": 200 },
      lastRpc: { chainId, providerOrigin: "https://rpc4.example", method: "batch" },
      lastCursor: { before: "100", after: "200", target: "300", persisted: true },
    });
    expect(Object.keys(performance.data.providers)).toHaveLength(3);
    const latencySummary = { assets: { fixture: performance.data } };
    const rejectedOutcomes = [{ assetId: "wm-m0", rejectionCode: "deployment-state-unavailable", failedRouteId: "route", journalId: "journal" }];
    const compacted = compactCronMetadataForPersistence(JSON.stringify({
      reason: "supply-attribution-blocking-rejections", latencySummary, rejectedOutcomes, oversizedDiagnostic: "x".repeat(20_000),
    }), undefined, "sync-v9-supply-attribution");
    expect(compacted.compacted).toBe(true);
    expect(JSON.parse(compacted.metadata!).latencySummary).toEqual(latencySummary);
    expect(JSON.parse(compacted.metadata!).rejectedOutcomes).toEqual(rejectedOutcomes);
    expect(compacted.persistedBytes).toBeLessThanOrEqual(8192);
  } finally { vi.useRealTimers(); }
});

it("retains elapsed time and in-flight RPC context when a child times out", async () => {
  vi.useFakeTimers();
  try {
    rpcMocks.xaut.mockImplementation(async (input) => {
      input.onPhase("pending-authentication");
      const [config] = input.chainRpcs.values();
      config.onRpcRequest({ providerOrigin: "https://slow.example", method: "eth_getCode", rpcCalls: 1, signal: input.signal });
      await new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true }));
    });
    const pending = capture(xautFixedInput());
    await vi.advanceTimersByTimeAsync(30_001);
    const result = await pending;
    expect(result.failureReasonById?.["xaut-tether"]).toBe("asset-timeout");
    expect(result.performanceById?.["xaut-tether"]).toMatchObject({
      elapsedMs: 30_000, evmRpcRequests: 1,
      phaseElapsedMs: { "pending-authentication": 30_000 },
      lastRpc: { providerOrigin: "https://slow.example", method: "eth_getCode" },
    });
  } finally { vi.useRealTimers(); }
});

describe("Safety Score V9 lock/mint supply attribution", () => {
  beforeEach(() => {
    rpcMocks.centrifuge.mockReset();
    rpcMocks.xaut.mockReset();
    rpcMocks.wm.mockReset();
  });

  it("rejects a wall-clock capture floor before the exact source clock", async () => {
    await expect(capture(xautFixedInput(), { notBeforeSec: CLOCK - 1 }))
      .rejects.toThrow("Supply attribution capture floor must be a safe integer at or after its exact base-input clock");
    expect(rpcMocks.xaut).not.toHaveBeenCalled();
  });

  async function captureWithUpstreamXaut() {
    const input = xautFixedInput({ Ethereum: { current: XAUT_USD } });
    const res = await capture(input);
    expect(res.attributionById).toEqual({});
    expect(chainRows(withCapture(input, res), "xaut-tether")).toEqual({});
    return res;
  }

  it("journals an unexpected observer failure without trusting the upstream XAUT chain map", async () => {
    rpcMocks.xaut.mockRejectedValue(new Error("RPC returned an undecodable deployment state"));
    const res = await captureWithUpstreamXaut();
    expect(res.journalRecords).toEqual([expect.objectContaining({
      rejectionCode: "deployment-state-unavailable", admissionCode: rejected("upstream"),
      fallbackCode: AGGREGATE_FALLBACK, failedRouteId: null, sourceObservedAtSec: null, contentSha256: null,
    })]);
  });

  it("propagates cancellation instead of recording an ordinary source rejection", async () => {
    const controller = new AbortController();
    const reason = new Error("Capture cancelled by its lease owner");
    controller.abort(reason);
    rpcMocks.xaut.mockRejectedValue(reason);
    await expect(capture(xautFixedInput(), undefined, controller.signal)).rejects.toBe(reason);
  });

  it("drops a hard diagnostic once the bounded store is full of hard failures", async () => {
    rpcMocks.xaut.mockImplementation(async (input) => {
      for (let i = 0; i < 129; i++) {
        emitSupplyAttributionDiagnostic(input.onDiagnostic, {
          observer: "economic-deployment", sourceId: `xaut-hard-failure-${i}`, chainId: "ethereum",
          hardEvidenceFailure: true, failurePredicate: "packet-reconciliation-failed",
        });
      }
      return unavailableAttempt();
    });
    const res = await capture(xautFixedInput());
    const diagnostics = res.diagnosticsById?.["xaut-tether"] ?? [];
    expect(diagnostics).toHaveLength(128);
    expect(diagnostics[diagnostics.length - 1]?.sourceId).toBe("xaut-hard-failure-127");
    expect(diagnostics.some((row) => row.sourceId === "xaut-hard-failure-128")).toBe(false);
    expect(diagnostics.every((row) => row.hardEvidenceFailure)).toBe(true);
  });

  it("rejects a V2 group allocation that underflows aggregate USD supply", () => {
    expect(deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd: Number.MIN_VALUE, registryFingerprint: "a".repeat(64),
      scoringClockSec: CLOCK, observation: makeXautObservation({ clockSec: CLOCK }),
    })).toBeNull();
  });

  it("captures an identity-bound V9-only group partition and leaves the source row unchanged", async () => {
    const groupUsd = XAUT_USD * 0.04198469365;
    rpcMocks.xaut.mockResolvedValue({
      status: "accepted",
      attribution: {
        model: "canonical-lock-mint-group-partition-v2", assetId: "xaut-tether", observedAtSec: CLOCK - 100,
        registryFingerprint: "a".repeat(64), routeInventoryDigest: "b".repeat(64),
        canonical: { routeId: "ethereum:0x68749665ff8d2d112fa859aa293f07a622782f38", chainId: "ethereum", currentSupplyUsd: XAUT_USD - groupUsd },
        representationGroup: {
          deploymentRouteKey: "representation-group:xaut-tether:xaut0-omnichain", representationId: "xaut0-omnichain",
          routeIds: ["arbitrum:xaut0"], riskTier: "external-lock-mint", failureDomainKeys: ["protocol:xaut0-omnichain"], currentSupplyUsd: groupUsd,
        },
        observation: { blockTimeSec: CLOCK - 100 },
      },
    });
    const fixedInput = xautFixedInput();
    const before = structuredClone(fixedInput);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue((CLOCK + 60) * 1_000);
    const res = await capture(fixedInput, {}).finally(() => nowSpy.mockRestore());
    const captured = res.attributionById;

    expect(fixedInput).toEqual(before);
    expect(captured["xaut-tether"]).toMatchObject({ model: "canonical-lock-mint-group-partition-v2", observedAtSec: CLOCK - 100 });
    const attribution = captured["xaut-tether"]!;
    if (attribution.model !== "canonical-lock-mint-group-partition-v2") throw new Error("Expected canonical lock/mint group attribution");
    expect(attribution.canonical.currentSupplyUsd + attribution.representationGroup.currentSupplyUsd).toBe(XAUT_USD);
    expect(chainRows(withCapture(fixedInput, res), "xaut-tether")).toEqual({
      ethereum: { current: XAUT_USD - groupUsd },
      "representation-group:xaut-tether:xaut0-omnichain": { current: groupUsd },
    });
    expect(rpcMocks.xaut).toHaveBeenCalledWith(expect.objectContaining({
      aggregateSupplyUsd: XAUT_USD, registryFingerprint: "a".repeat(64), scoringClockSec: CLOCK + 60,
    }));
    expect(res.captureClockSec).toBe(CLOCK + 60);
    expectSingleJournal(res, {
      assetId: "xaut-tether", sourceId: "xaut.canonical-lock-mint-group-partition.v2",
      sourceOriginClass: "issuer-disclosure-plus-onchain", scoringClockSec: CLOCK + 60,
      admissionCode: "supply-attribution.admission.accepted", fallbackCode: "supply-attribution.fallback.not-used",
    });
  });

  it("ages an attributed USD partition from its older aggregate observation", () => {
    const fixedInput = xautFixedInput();
    fixedInput.aggregateCirculatingById["xaut-tether"]!.observedAtSec = CLOCK - 900;
    fixedInput.safetyScoreV9SupplyAttributionById = {
      "xaut-tether": {
        model: "canonical-lock-mint-partition-v1", observedAtSec: CLOCK - 100,
        currentSupplyUsdByChain: { Ethereum: XAUT_USD * 0.96, "XAUt0 lock-mint pool": XAUT_USD * 0.04 },
      },
    };
    expect(chainRows(fixedInput, "xaut-tether")).toEqual({
      Ethereum: { current: XAUT_USD * 0.96 },
      "XAUt0 lock-mint pool": { current: XAUT_USD * 0.04 },
    });
    expect(observedAt(fixedInput, "xaut-tether", CLOCK)).toBe(CLOCK - 900);
    fixedInput.aggregateCirculatingById["xaut-tether"]!.observedAtSec = null;
    expect(observedAt(fixedInput, "xaut-tether", CLOCK - 600)).toBe(CLOCK - 600);
  });

  it("rechecks XAUT despite an upstream chain map and fails closed on unavailable evidence", async () => {
    rpcMocks.xaut.mockResolvedValue({
      status: "rejected", rejectionCode: "deployment-identity-mismatch", rejectedSourceObservedAtSec: null,
      failedRouteId: "ethereum:0x68749665ff8d2d112fa859aa293f07a622782f38",
    });
    const res = await captureWithUpstreamXaut();
    expect(rpcMocks.xaut).toHaveBeenCalledTimes(1);
    expect(res.journalRecords[0]).toMatchObject({
      admissionCode: rejected("identity-drift"), fallbackCode: AGGREGATE_FALLBACK,
      rejectionCode: "deployment-identity-mismatch", sourceObservedAtSec: null,
    });
  });

  function mockWmAt(observedAtSec: number) {
    rpcMocks.wm.mockImplementation(async () => {
      vi.setSystemTime(observedAtSec * 1_000);
      return makePartitionAttempt("wm-m0", observedAtSec);
    });
  }

  it("journals a bounded post-clock wM Solana-finality packet", async () => {
    mockWmAt(CLOCK + 5);
    const res = await capture(wmFixedInput());
    expect(res.attributionById["wm-m0"]).toMatchObject({ observedAtSec: CLOCK + 5 });
    expectSingleJournal(res, {
      assetId: "wm-m0", sourceId: "wm.reviewed-deployment-unit-partition.v1",
      admissionCode: "supply-attribution.admission.accepted", sourceObservedAtSec: CLOCK + 5,
    });
  });

  it("quarantines a +300s wM packet while the cohort still produces a generation", async () => {
    mockWmAt(CLOCK + 300);
    rpcMocks.xaut.mockResolvedValue({ status: "rejected", rejectionCode: "transparency-source-unavailable", rejectedSourceObservedAtSec: null, failedRouteId: null });
    const fixedInput = wmFixedInput(true);
    const res = await capture(fixedInput);
    expect(res.attributionById).not.toHaveProperty("wm-m0");
    expect(res.journalRecords).toHaveLength(2);
    expect(res.journalRecords.find((r) => r.assetId === "wm-m0")).toMatchObject({
      admissionCode: rejected("upstream"), rejectionCode: "deployment-state-unavailable", sourceObservedAtSec: null,
    });
    expect(createSafetyScoreV9SupplyAttributionGeneration({ fixedInput, capture: res, capturedAtSec: CLOCK + 300 })).toMatchObject({
      observedAssetIds: ["wm-m0", "xaut-tether"], acceptedAssetIds: [], rejectedAssetIds: ["wm-m0", "xaut-tether"],
    });
  });

  it.each([
    ["transparency-source-config-unavailable", rejected("identity-drift"), null],
    ["transparency-source-unavailable", rejected("upstream"), null],
    ["transparency-payload-invalid", rejected("invalid-payload"), null],
    ["transparency-stale", rejected("stale"), CLOCK - 10],
    ["transparency-clock-skew", rejected("skew"), CLOCK + 1],
    ["transparency-onchain-mismatch", rejected("reconciliation"), null],
    ["transparency-liability-state-invalid", rejected("reconciliation"), null],
  ] as const)("maps %s to %s without a generic deployment error", async (rejectionCode, admissionCode, rejectedSourceObservedAtSec) => {
    rpcMocks.xaut.mockResolvedValue({ status: "rejected", rejectionCode, rejectedSourceObservedAtSec, failedRouteId: null });
    const res = await capture(xautFixedInput());
    expect(res.journalRecords[0]).toMatchObject({
      sourceOriginClass: "issuer-disclosure-plus-onchain", admissionCode, fallbackCode: AGGREGATE_FALLBACK,
      rejectionCode, sourceObservedAtSec: rejectedSourceObservedAtSec,
    });
  });

  it.each([
    ["deployment-identity-mismatch", rejected("identity-drift")],
    ["deployment-observation-skew", rejected("skew")],
    ["deployment-observation-window-insufficient", rejected("skew")],
  ] as const)("restores aggregate-only bridge materiality after %s", async (rejectionCode, admissionCode) => {
    const failedRouteId = "base:0x437cc33344a0b27a429f795ff6b469c72698b291";
    rpcMocks.wm.mockResolvedValue({ status: "rejected", rejectionCode, failedRouteId });
    const fixedInput = wmFixedInput();
    const res = await capture(fixedInput);
    expect(res.attributionById).not.toHaveProperty("wm-m0");
    expectSingleJournal(res, {
      assetId: "wm-m0", admissionCode, fallbackCode: AGGREGATE_FALLBACK, rejectionCode, failedRouteId, contentSha256: null,
    });
    expect(supplyReview(
      withCapture(fixedInput, res),
      "wm-m0",
      wmRiskReview.bridgeRouteRisk as BridgeRouteRiskProfile,
    )).toBeNull();
  });
});

describe("Safety Score V9 Centrifuge burn/mint supply attribution", () => {
  const assetId = "jtrsy-anemoy";
  const sourceId = "centrifuge.reviewed-deployment-unit-partition.v1";
  const aggregateSupplyUsd = 51_033_069.79770032;

  beforeEach(() => { rpcMocks.centrifuge.mockReset(); });

  const fixedInput = (rows?: ChainRows) => attributionInput({ [assetId]: { circulating: { peggedUSD: aggregateSupplyUsd }, rows } });

  it("admits one complete onchain packet and journals its provenance", async () => {
    rpcMocks.centrifuge.mockResolvedValue(makePartitionAttempt(assetId, CLOCK - 10, [
      { chainId: "ethereum", currentSupplyUsd: aggregateSupplyUsd * 0.6 },
      { chainId: "ethereum", currentSupplyUsd: aggregateSupplyUsd * 0.1 },
      { chainId: "plume", currentSupplyUsd: aggregateSupplyUsd * 0.3 },
    ], CLOCK - 30));
    const res = await capture(fixedInput());
    expect(res.attributionById[assetId]).toMatchObject({ model: "reviewed-deployment-unit-partition-v1", observedAtSec: CLOCK - 10 });
    expect(rpcMocks.centrifuge).toHaveBeenCalledWith(expect.objectContaining({
      assetId, aggregateSupplyUsd, registryFingerprint: "a".repeat(64), scoringClockSec: CLOCK,
    }));
    expectSingleJournal(res, {
      assetId, sourceId, sourceOriginClass: "onchain-observation",
      admissionCode: "supply-attribution.admission.accepted", fallbackCode: "supply-attribution.fallback.not-used",
      sourceObservedAtSec: CLOCK - 10,
    });
    expect(chainRows(withCapture(fixedInput(), res), assetId)).toEqual({
      ethereum: { current: aggregateSupplyUsd * 0.6 + aggregateSupplyUsd * 0.1 },
      plume: { current: aggregateSupplyUsd * 0.3 },
    });
  });

  it("does not let a positive partial provider row suppress the deployment census", async () => {
    rpcMocks.centrifuge.mockResolvedValue(unavailableAttempt());
    const input = fixedInput({ Ethereum: { current: aggregateSupplyUsd } });
    const before = structuredClone(input);
    const res = await capture(input);
    expect(res.expectedAssetIds).toEqual([assetId]);
    expect(res.attributionById).toEqual({});
    expect(res.journalRecords).toEqual([expect.objectContaining({ assetId, rejectionCode: "deployment-state-unavailable", fallbackCode: AGGREGATE_FALLBACK })]);
    expect(input).toEqual(before);
    expect(rpcMocks.centrifuge).toHaveBeenCalledOnce();
    expect(supplyReview(
      withCapture(input, res),
      assetId,
      ACTIVE_META_BY_ID.get(assetId)!.bridgeRouteRisk,
    )).toBeNull();
  });

  it("fails closed to aggregate-only when any deployment identity drifts", async () => {
    const failedRouteId = "plume:0xa5d465251fbcc907f5dd6bb2145488dfc6a2627b";
    rpcMocks.centrifuge.mockResolvedValue({ status: "rejected", rejectionCode: "deployment-identity-mismatch", failedRouteId });
    const res = await capture(fixedInput());
    expect(res.attributionById).not.toHaveProperty(assetId);
    expect(res.journalRecords[0]).toMatchObject({
      assetId, sourceId,
      admissionCode: rejected("identity-drift"), fallbackCode: AGGREGATE_FALLBACK,
      rejectionCode: "deployment-identity-mismatch", failedRouteId, contentSha256: null,
    });
  });
});

describe("Safety Score V9 chain-supply ceilings (v10.38)", () => {
  const ceilings = supplyPolicy.chainSupplyMaxAgeBySource;
  const defaultCeilingSec = ceilings.defaultMaxAgeSec + ceilings.carryForwardExtraSec;
  const sourceIdOf = (attribution: unknown): string =>
    safetyScoreV9ChainSupplySourceId({ safetyScoreV9SupplyAttributionById: attribution === undefined ? {} : { alpha: attribution } } as unknown as SafetyScoreV9CompilerInput, "alpha");
  const maxAgeOf = (attribution: unknown, assetId = "alpha") =>
    safetyScoreV9ChainSupplyMaxAgeSec({
      clockSec: CLOCK, aggregateCirculatingById: {}, chainCirculatingById: {},
      safetyScoreV9SupplyAttributionById: { [assetId]: attribution },
    } as unknown as SafetyScoreV9CompilerInput, assetId, 1800);

  it("keeps provider chain-circulating rows at the default-plus-carry ceiling", () => {
    expect(ceilings.maxAgeSecBySource[PROVIDER_SOURCE]).toBe(defaultCeilingSec);
    expect(defaultCeilingSec).toBe(5_400);
    expect(sourceMaxAge(PROVIDER_SOURCE)).toBe(defaultCeilingSec);
    expect(sourceMaxAge(PROVIDER_SOURCE, 900)).toBe(defaultCeilingSec);
    expect(sourceIdOf(undefined)).toBe(PROVIDER_SOURCE);
    expect(maxAgeOf(undefined)).toBe(defaultCeilingSec);
  });

  it("fails an unlisted source closed to the policy default window", () => {
    for (const sourceId of [LOCK_MINT_SOURCE, DEPLOYMENT_SOURCE, "unlisted-future-lane"]) {
      expect(sourceMaxAge(sourceId), sourceId).toBe(defaultCeilingSec);
    }
    expect(sourceMaxAge("unlisted-future-lane", null)).toBe(defaultCeilingSec);
  });

  it("lets an unlisted source clock tighten the default window but never widen it", () => {
    expect(sourceMaxAge(LOCK_MINT_SOURCE, 900)).toBe(900 + ceilings.carryForwardExtraSec);
    expect(sourceMaxAge(LOCK_MINT_SOURCE, 30 * 86_400)).toBe(defaultCeilingSec);
  });

  it("resolves every attribution model to the source id its ceiling is keyed by", () => {
    expect(sourceIdOf({ model: "canonical-lock-mint-partition-v1" })).toBe(LOCK_MINT_SOURCE);
    expect(sourceIdOf({ model: "canonical-lock-mint-group-partition-v2" })).toBe(LOCK_MINT_SOURCE);
    expect(sourceIdOf({ model: "reviewed-deployment-unit-partition-v1" })).toBe(DEPLOYMENT_SOURCE);
    expect(sourceIdOf({ model: "reviewed-economic-deployment-partition-v1" })).toBe(supplyPolicy.journalSourceId);
  });

  it("keeps per-asset lane admission windows ahead of the generic source ceiling", () => {
    const economic = (...chains: string[]) => maxAgeOf({
      model: "reviewed-economic-deployment-partition-v1", deployments: chains.map(chainId => ({ chainId })),
    });
    expect(economic("ethereum")).toBe(supplyPolicy.observationMaxAgeSec);
    expect(economic("ethereum", "optimism"))
      .toBe(supplyPolicy.observationMaxAgeSec + supplyPolicy.finalityMarginSecByChainId.optimism!);
    const group = { model: "canonical-lock-mint-group-partition-v2" };
    expect(maxAgeOf(group, "xaut-tether")).toBe(XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC);
    expect(maxAgeOf({ ...group, carriedForwardFromGenerationId: "gen-prior" }, "xaut-tether"))
      .toBe(XAUT_SUPPLY_ATTRIBUTION_CARRY_FORWARD_MAX_AGE_SEC);
    expect(XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC).toBeLessThan(defaultCeilingSec);
  });
});

describe("Supply attribution shadow census projection", () => {
  beforeEach(() => { rpcMocks.xaut.mockResolvedValue(unavailableAttempt()); });

  function expectAbsentCensus(result: Capture) {
    expect("deploymentSupplyCensusById" in result).toBe(false);
    expect("deploymentSupplyCensus" in result).toBe(false);
  }

  const CENSUS_TOKEN = `0x${"d".repeat(40)}`;

  function censusPacket(): SafetyScoreV9DeploymentSupplyCensus {
    const shareUpper = 1 / XAUT_USD;
    return {
      model: "deployment-supply-census-v1", observedAtSec: CLOCK,
      deployments: [{
        routeId: `ethereum:${CENSUS_TOKEN}`, chainId: "ethereum", tokenAddress: CENSUS_TOKEN, readKind: "evm-total-supply",
        pin: { kind: "evm-header", blockNumber: 20_000_000, blockHash: `0x${"b".repeat(64)}`, blockTimeSec: CLOCK - 60, runtimeCodeSha256: "a".repeat(64) },
        decimals: 6, totalSupplyRaw: "1000000", referencePriceUsd: 1, referencePriceObservedAtSec: CLOCK - 30,
        supplyUsdUpper: 1, shareUpper, evidenceKind: "upper-bound",
      }],
      conservation: {
        aggregateSupplyUsd: XAUT_USD, measuredSupplyUsd: 1, measuredShareSum: shareUpper,
        relativeTolerance: supplyPolicy.conservationRelativeTolerance, absoluteToleranceUsd: supplyPolicy.conservationAbsoluteToleranceUsd,
        rosterComplete: true, conserved: true,
      },
      rejected: [],
    };
  }

  it("carries the admitted census map and its provenance, and adds no key when absent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLOCK * 1_000);
    const uuid = vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000000");
    const { baseInputGenerationId: sourceBaseInputGenerationId, registryFingerprint } = xautFixedInput();
    const withCensus = createLatestSchemaSqlite();
    const withoutCensus = createLatestSchemaSqlite();
    try {
      const generation = createSafetyScoreV9DeploymentSupplyCensusGeneration({
        schemaVersion: 1, kind: "safety-score-v9-deployment-supply-census-generation",
        sourceBaseInputGenerationId, registryFingerprint,
        capturedAtSec: CLOCK, censusById: { "xaut-tether": censusPacket() },
      });
      await writeSafetyScoreV9DeploymentSupplyCensusGeneration(withCensus.db, generation);

      const carried = await capture(xautFixedInput(), { db: withCensus.db });
      expect(carried.deploymentSupplyCensusById).toEqual({ "xaut-tether": censusPacket() });
      expect(carried.deploymentSupplyCensus).toEqual({
        state: "ok", generationId: generation.generationId, capturedAtSec: CLOCK,
        registryFingerprint, sourceBaseInputGenerationId,
        maxAgeSec: SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MAX_AGE_SEC, excluded: [],
      });

      const absent = await capture(xautFixedInput(), { db: withoutCensus.db });
      const storeless = await capture(xautFixedInput(), {});
      expectAbsentCensus(absent);
      const structural = (c: typeof absent) => stableJsonStringifyV1({ ...c, journalRecords: [], performanceById: {} });
      expect(Object.keys(absent).sort()).toEqual(Object.keys(storeless).sort());
      expect(structural(absent)).toBe(structural(storeless));
    } finally {
      uuid.mockRestore(); withCensus.sqlite.close(); withoutCensus.sqlite.close(); vi.useRealTimers();
    }
  });

  it("keeps the attribution capture when the shadow census store read fails", async () => {
    const failingDb = { prepare: () => { throw new Error("D1 census read unavailable"); } } as unknown as D1Database;
    const res = await capture(xautFixedInput(), { db: failingDb });
    expectAbsentCensus(res);
    expect(res.attributionById).toEqual({});
    expect(res.journalRecords).toEqual([expect.objectContaining({ assetId: "xaut-tether", rejectionCode: "deployment-state-unavailable" })]);
  });
});

describe("Supply attribution complete-provider precedence", () => {
  it("requires every wM chain, including observed-zero legs, before skipping its census", () => {
    const assetId = "wm-m0";
    const chains = ACTIVE_META_BY_ID.get(assetId)!.bridgeRouteRisk!.routes!.map((r) => r.destinationChain!);
    expect(new Set(chains).size).toBe(chains.length);
    const rows = Object.fromEntries(chains.map((chain, i) => {
      const current = i === 0 ? 100 : 0;
      return [chain, { current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current }];
    }));
    const input = attributionInput({ [assetId]: { circulating: { peggedUSD: 100 }, rows } });
    expect(expectedAssetIds(input)).toEqual([]);

    for (const mutate of [
      (draft: ReportCardsFixedInput) => { delete draft.chainCirculatingById[assetId]![chains[chains.length - 1]!]; },
      (draft: ReportCardsFixedInput) => { draft.chainCirculatingById[assetId]![chains[0]!]!.current = 99; },
      (draft: ReportCardsFixedInput) => { draft.aggregateCirculatingById[assetId]!.observedAtSec = CLOCK - 7_200; },
    ]) {
      const copy = structuredClone(input);
      mutate(copy);
      expect(expectedAssetIds(copy)).toEqual([assetId]);
    }
  });

  it("enforces attribution-evidence primitive clock, format, probe, and observation invariants", async () => {
    expect(isAttributionClockCurrent(1000, 950, 60)).toBe(true);
    expect(isAttributionClockCurrent(1000, 1001, 60)).toBe(false);
    expect(hasAttributionClockSkew([100, 170], 60)).toBe(true);
    expect(isValidUint256String("0") && !isValidUint256String("-1")).toBe(true);
    expect(isValidEvmBlockHash(`0x${"a".repeat(64)}`) && !isValidEvmBlockHash("0x1234")).toBe(true);
    expect(resolveAttributionEvmRpcUrl("ethereum", { ethereum: "https://rpc.example" })).toBe("https://rpc.example");
    expect(resolveAttributionEvmRpcUrl("hyperevm")).toBeTruthy();

    const blockers = new Set<string>();
    const sources: string[] = [];
    const ac = new AbortController();
    expect(await runBoundedAttributionProbe({
      chain: "ethereum", url: "https://rpc.example", signal: ac.signal, timeoutMs: 500, sources, blockers,
      read: async () => null,
    })).toBeNull();
    expect(sources).toEqual(["https://rpc.example"]);
    expect([...blockers]).toEqual(["ethereum-pin-or-identity-unverified"]);

    const baseRow = {
      status: "accepted" as const, observedAtSec: 1000, rawTokenUnits: "1000", blockNumber: "10",
      decimals: 6, blockHash: `0x${"b".repeat(64)}`,
    } as never;
    expect(validateAttributionObservation({ rows: [], decimals: 6, requireEvmBlockHash: true, clockSec: 1000, maxAgeSec: 60 }).issue).toBe("missing");
    expect(validateAttributionObservation({ rows: [baseRow, baseRow], decimals: 6, requireEvmBlockHash: true, clockSec: 1000, maxAgeSec: 60 }).issue).toBe("duplicate");
    expect(validateAttributionObservation({ rows: [baseRow], decimals: 6, requireEvmBlockHash: true, clockSec: 1000, maxAgeSec: 60 }).issue).toBeNull();
    expect(validateAttributionObservation({ rows: [baseRow], decimals: 6, requireEvmBlockHash: true, clockSec: 1200, maxAgeSec: 60 }).issue).toBe("stale");
  });
});
