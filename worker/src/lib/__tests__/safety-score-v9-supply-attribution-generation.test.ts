import { installSupplyObservationClock } from "./safety-score-v9-supply-observation.test-support";
import "../../test-helpers/reviewed-deployment-catalog.test-support";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type { ReviewedDeploymentSupplyObservation, XautLockMintObservation } from "@shared/types/safety-score-v9-supply-attribution";
import {
  SUPPLY_ATTRIBUTION_CAPTURE_BUDGET,
  SUPPLY_ATTRIBUTION_GENERATION_MAX_BYTES,
  SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS,
  createSupplyAttributionJournalV1,
  type SupplyAttributionJournalV1Payload,
} from "@shared/lib/safety-score-v9-supply-attribution-journal";
import {
  normalizeFixedInput,
  type ReportCardsFixedInput,
} from "../report-cards-fixed-input";
import {
  SafetyScoreV9DeploymentSupplyCensusSchema,
  type SafetyScoreV9DeploymentSupplyCensus,
} from "@shared/types/safety-score-v9-deployment-supply-census";
import { deriveNativeV9BaseInputGenerationId } from "../safety-score-v9/native-input";
import {
  deriveReviewedDeploymentUnitPartition,
  CENTRIFUGE_BURN_MINT_ASSET_IDS,
  REVIEWED_ECONOMIC_SUPPLY_PLANS,
} from "../safety-score-v9/supply-attribution-contract";
import {
  deriveXautRepresentationGroupSupplyAttribution,
  XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC,
} from "../safety-score-v9/xaut-supply-attribution-contract";
import {
  applySafetyScoreV9SupplyAttributionGeneration as applyGen,
  buildSafetyScoreV9SupplyAttributionLastAdmitted as buildLastAdmitted,
  parseSafetyScoreV9SupplyAttributionLastAdmitted as parseLastAdmitted,
  computeSafetyScoreV9SupplyAttributionGenerationId as computeGenId,
  createSafetyScoreV9SupplyAttributionGeneration as createGen,
  diagnoseSafetyScoreV9SupplyAttributionGenerationCompatibility as diagnoseGenCompat,
  isSafetyScoreV9SupplyAttributionGenerationCompatible as isGenCompat,
  nextSafetyScoreV9SupplyAttributionDueAtSec as nextDueAtSec,
  parseSafetyScoreV9SupplyAttributionGeneration as parseGen,
  serializeSafetyScoreV9SupplyAttributionGeneration as serializeGen,
  type SafetyScoreV9SupplyAttributionGeneration,
} from "../safety-score-v9/supply-attribution-generation";
import {
  makeV9FixedInput,
  v9TestClockSec,
  makeWmDeploymentObservations,
  makeXautObservation,
  patchXautObservation,
} from "../../test-helpers/v9-fixed-input";
import { captureSafetyScoreV9SupplyAttribution as captureAttr } from "../safety-score-v9/supply-attribution-capture";
import { createDwellirNativeCapability } from "../dwellir-native";
import { safetyScoreV9SupplyAttributionExpectedAssetIds } from "../safety-score-v9/supply-attribution";
import { runBudgetedSupplyAttributionAssets as runBudgeted } from "../safety-score-v9/supply-attribution-capture-budget";
import { sleepWithSignal } from "../abort";
import { SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC } from "@shared/lib/cron-jobs";
import * as wmObserver from "../safety-score-v9/wm-supply-observer";
import * as xautObserver from "../safety-score-v9/xaut-supply-observer";
import * as economicObserver from "../safety-score-v9/economic-supply-observer";
import * as centrifugeObserver from "../safety-score-v9/centrifuge-supply-observer";
import type { SupplyAttributionAttemptDiagnostic } from "@shared/types/safety-score-v9-supply-attribution";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { appendSupplyAttributionJournalV1 } from "../safety-score-v9/supply-attribution-journal-store";
import * as attributionJournalStore from "../safety-score-v9/supply-attribution-journal-store";

const roundTripGeneration = (generation: Parameters<typeof serializeGen>[0]) => parseGen(serializeGen(generation));
const ETH_RPCS = new Map([["ethereum", {
  chainId: "ethereum", chainName: "Ethereum", type: "evm" as const, endpoints: [], explorerUrl: "",
}]]);

function reparseWithId(base: SafetyScoreV9SupplyAttributionGeneration, patch: Record<string, unknown>) {
  const { generationId: _id, ...rest } = base;
  const content = { ...rest, ...patch } as Parameters<typeof computeGenId>[0];
  return parseGen({ ...content, generationId: computeGenId(content) });
}

function makeJournalPayload(
  fixedInput: ReportCardsFixedInput,
  completedAtSec: number,
  spec: {
    assetId: string;
    attemptId: string;
    sourceId: SupplyAttributionJournalV1Payload["sourceId"];
    sourceOriginClass: SupplyAttributionJournalV1Payload["sourceOriginClass"];
    attribution: { routeInventoryDigest: string; observedAtSec: number };
  },
): SupplyAttributionJournalV1Payload {
  return {
    schemaVersion: 1,
    lane: "supply-attribution",
    assetId: spec.assetId,
    attemptId: spec.attemptId,
    sourceId: spec.sourceId,
    sourceOriginClass: spec.sourceOriginClass,
    baseInputGenerationId: fixedInput.baseInputGenerationId,
    sourceGeneration: fixedInput.sourceGeneration,
    registryFingerprint: fixedInput.registryFingerprint,
    routeInventoryDigest: spec.attribution.routeInventoryDigest,
    attemptCode: "supply-attribution.collector.attempted",
    admissionCode: "supply-attribution.admission.accepted",
    fallbackCode: "supply-attribution.fallback.not-used",
    attemptedAtSec: completedAtSec - 1,
    completedAtSec,
    scoringClockSec: fixedInput.clockSec,
    sourceObservedAtSec: spec.attribution.observedAtSec,
    failedRouteId: null,
    contentSha256: sha256Hex(stableJsonStringifyV1(spec.attribution)),
  };
}

function spyRejectingWmAndXaut(order: string[]) {
  vi.spyOn(wmObserver, "observeWmReviewedDeploymentUnitPartitionAttempt").mockImplementation(async () => {
    order.push("wm-m0");
    return { status: "rejected", rejectionCode: "deployment-state-unavailable", failedRouteId: null };
  });
  vi.spyOn(xautObserver, "observeXautRepresentationGroupSupplyAttributionAttempt").mockImplementation(async () => {
    order.push("xaut-tether");
    return { status: "rejected", rejectionCode: "deployment-state-unavailable", failedRouteId: null, rejectedSourceObservedAtSec: null };
  });
}

const SOURCE_CLOCK_SEC = v9TestClockSec();
installSupplyObservationClock(SOURCE_CLOCK_SEC);
const SOURCE_AGGREGATE_USD = 2_480_000_000;
const TARGET_AGGREGATE_USD = 3_000_000_000;

function withClockAndAggregate(
  input: ReportCardsFixedInput,
  clockSec: number,
  aggregateSupplyUsd: number,
): ReportCardsFixedInput {
  const {
    baseInputGenerationId: _baseInputGenerationId,
    ...withoutBaseIdentity
  } = input;
  return normalizeFixedInput({
    ...withoutBaseIdentity,
    capturedAt: new Date(clockSec * 1_000).toISOString(),
    sourceGeneration: `report-cards:v8:fixture:${clockSec}`,
    clockSec,
    updatedAt: clockSec,
    inputFreshness: {
      dexLiquidity: {
        ...input.inputFreshness.dexLiquidity,
        ageSeconds:
          clockSec - input.inputFreshness.dexLiquidity.updatedAt!,
      },
      redemptionBackstops: input.inputFreshness.redemptionBackstops,
    },
    aggregateCirculatingById: {
      ...input.aggregateCirculatingById,
      "xaut-tether": {
        circulating: { peggedGOLD: aggregateSupplyUsd },
        observedAtSec: clockSec,
      },
    },
  });
}

function xautObservation(): XautLockMintObservation {
  return makeXautObservation({ clockSec: SOURCE_CLOCK_SEC });
}

function acceptedGenerationFixture(fixedInput: ReportCardsFixedInput) {
  const attribution = deriveXautRepresentationGroupSupplyAttribution({
    aggregateSupplyUsd: SOURCE_AGGREGATE_USD,
    registryFingerprint: fixedInput.registryFingerprint,
    scoringClockSec: fixedInput.clockSec,
    observation: xautObservation(),
  })!;
  const completedAtSec = SOURCE_CLOCK_SEC + 10;
  const journalPayload = makeJournalPayload(fixedInput, completedAtSec, {
    assetId: "xaut-tether",
    attemptId: "supply-attribution:generation-fixture",
    sourceId: "xaut.canonical-lock-mint-group-partition.v2",
    sourceOriginClass: "issuer-disclosure-plus-onchain",
    attribution,
  });
  return { fixedInput, attribution, completedAtSec, journalPayload };
}

function createAcceptedGenerationFromFixture(
  fixture: ReturnType<typeof acceptedGenerationFixture>,
  journalOverrides: Partial<SupplyAttributionJournalV1Payload> = {},
  extra: { attributionById?: Record<string, typeof fixture.attribution>; deploymentSupplyCensus?: unknown } = {},
) {
  const journal = createSupplyAttributionJournalV1({ ...fixture.journalPayload, ...journalOverrides });
  return createGen({
    fixedInput: fixture.fixedInput,
    capturedAtSec: fixture.completedAtSec,
    capture: {
      captureClockSec: fixture.fixedInput.clockSec,
      expectedAssetIds: ["xaut-tether"],
      attributionById: extra.attributionById ?? { "xaut-tether": fixture.attribution },
      journalRecords: [journal],
    },
    ...(extra.deploymentSupplyCensus !== undefined ? { deploymentSupplyCensus: extra.deploymentSupplyCensus as never } : {}),
  });
}

function censusBinding(fixture: ReturnType<typeof acceptedGenerationFixture>) {
  return {
    generationId: "safety-score-v9-deployment-supply-census:v1:fixture",
    registryFingerprint: fixture.fixedInput.registryFingerprint,
    sourceBaseInputGenerationId: fixture.fixedInput.baseInputGenerationId,
  };
}

function censusPacket(clockSec: number): SafetyScoreV9DeploymentSupplyCensus {
  return SafetyScoreV9DeploymentSupplyCensusSchema.parse({
    model: "deployment-supply-census-v1",
    observedAtSec: clockSec,
    deployments: [{
      routeId: "ethereum:0x0000000000000000000000000000000000000001",
      chainId: "ethereum",
      tokenAddress: "0x0000000000000000000000000000000000000001",
      readKind: "evm-total-supply",
      pin: {
        kind: "evm-header",
        blockNumber: 1,
        blockHash: `0x${"1".repeat(64)}`,
        blockTimeSec: clockSec - 120,
        runtimeCodeSha256: "2".repeat(64),
      },
      decimals: 6,
      totalSupplyRaw: "100000000",
      referencePriceUsd: 1,
      referencePriceObservedAtSec: clockSec - 60,
      supplyUsdUpper: 100,
      shareUpper: 1,
      evidenceKind: "upper-bound",
    }],
    conservation: {
      aggregateSupplyUsd: 100,
      measuredSupplyUsd: 100,
      measuredShareSum: 1,
      relativeTolerance: 1e-12,
      absoluteToleranceUsd: 0.000001,
      rosterComplete: true,
      conserved: true,
    },
    rejected: [],
  });
}

// Production XAUT observations are pinned to a finalized Ethereum block and are
// already 780-1150s old when the generation is published, while wM/Centrifuge
// route reads land within ~30s of capture.
const XAUT_OBSERVATION_LAG_SEC = 1_000;
// Beyond anything production emits: the only lag that can still age past XAUT's
// 3600s override while the generation itself stays inside its 1800s window.
const XAUT_STALE_OBSERVATION_LAG_SEC = 3_000;
const WM_SOURCE_AGGREGATE_USD = 87_020_618.58982982;
const WM_TARGET_AGGREGATE_USD = 91_400_000.25;

const WM_RAW_SUPPLY_BY_ROUTE: Record<string, string> = {
  "ethereum:0x437cc33344a0b27a429f795ff6b469c72698b291": "86712798085682",
  "arbitrum:0x437cc33344a0b27a429f795ff6b469c72698b291": "88459935972",
  "base:0x437cc33344a0b27a429f795ff6b469c72698b291": "70802728527",
  "plume:0x437cc33344a0b27a429f795ff6b469c72698b291": "0",
  "solana:mzeroXDoBpRVhnEXBra27qzAMdxgpWVY3DzQW7xMVJp": "247794997129",
};

const WM_BLOCK_TIME_OFFSET_BY_CHAIN: Record<string, number> = {
  ethereum: -25,
  arbitrum: -18,
  base: -17,
  plume: -16,
  solana: -29,
};

/** Every deployment must remain current; the oldest block owns admission age. */
const WM_FRESHNESS_OFFSET_SEC = Math.min(
  ...Object.values(WM_BLOCK_TIME_OFFSET_BY_CHAIN),
);
const REVIEWED_DEPLOYMENT_MAX_AGE_SEC = 1_800;

function wmObservations(): ReviewedDeploymentSupplyObservation[] {
  return makeWmDeploymentObservations({
    clockSec: SOURCE_CLOCK_SEC,
    rawSupplyByRoute: WM_RAW_SUPPLY_BY_ROUTE,
    blockTimeByChain: Object.fromEntries(
      Object.entries(WM_BLOCK_TIME_OFFSET_BY_CHAIN).map(([chainId, offset]) => [chainId, SOURCE_CLOCK_SEC + offset]),
    ),
  });
}

/** Adds wM to the expected inventory by removing its upstream chain supply. */
function withWmAggregate(
  input: ReportCardsFixedInput,
  wmAggregateSupplyUsd: number,
): ReportCardsFixedInput {
  const {
    baseInputGenerationId: _baseInputGenerationId,
    ...withoutBaseIdentity
  } = input;
  const { "wm-m0": _wmChainSupply, ...chainCirculatingById } =
    input.chainCirculatingById;
  return normalizeFixedInput({
    ...withoutBaseIdentity,
    chainCirculatingById,
    aggregateCirculatingById: {
      ...input.aggregateCirculatingById,
      "wm-m0": {
        circulating: { peggedUSD: wmAggregateSupplyUsd },
        observedAtSec: input.clockSec,
      },
    },
  });
}

function laggedXautObservation(lagSec: number): XautLockMintObservation {
  const observation = xautObservation();
  return patchXautObservation(observation, {
    blockTimeSec: SOURCE_CLOCK_SEC - lagSec,
    disclosure: {
      sourceTimestampSec: SOURCE_CLOCK_SEC - lagSec - 100,
    },
  });
}

function createCoTenantGeneration(
  fixedInput: ReportCardsFixedInput,
  xautObservationLagSec = XAUT_OBSERVATION_LAG_SEC,
) {
  const xautAttribution = deriveXautRepresentationGroupSupplyAttribution({
    aggregateSupplyUsd: SOURCE_AGGREGATE_USD,
    registryFingerprint: fixedInput.registryFingerprint,
    scoringClockSec: fixedInput.clockSec,
    observation: laggedXautObservation(xautObservationLagSec),
  })!;
  const wmAttribution = deriveReviewedDeploymentUnitPartition({
    assetId: "wm-m0",
    aggregateSupplyUsd: WM_SOURCE_AGGREGATE_USD,
    registryFingerprint: fixedInput.registryFingerprint,
    scoringClockSec: fixedInput.clockSec,
    observations: wmObservations(),
  })!;
  const completedAtSec = SOURCE_CLOCK_SEC + 10;
  const journalFor = (
    assetId: string,
    sourceId: SupplyAttributionJournalV1Payload["sourceId"],
    sourceOriginClass: SupplyAttributionJournalV1Payload["sourceOriginClass"],
    attribution: { routeInventoryDigest: string; observedAtSec: number },
  ) => createSupplyAttributionJournalV1(makeJournalPayload(fixedInput, completedAtSec, {
    assetId, attemptId: `supply-attribution:co-tenant-${assetId}`, sourceId, sourceOriginClass, attribution,
  }));

  return createGen({
    fixedInput,
    capturedAtSec: completedAtSec,
    capture: {
      captureClockSec: fixedInput.clockSec,
      expectedAssetIds: ["wm-m0", "xaut-tether"],
      attributionById: { "wm-m0": wmAttribution, "xaut-tether": xautAttribution },
      journalRecords: [
        journalFor("wm-m0", "wm.reviewed-deployment-unit-partition.v1", "onchain-observation", wmAttribution),
        journalFor("xaut-tether", "xaut.canonical-lock-mint-group-partition.v2", "issuer-disclosure-plus-onchain", xautAttribution),
      ],
    },
  });
}

type FixtureCache = {
  acceptedFixture: ReturnType<typeof acceptedGenerationFixture>;
  acceptedGeneration: ReturnType<typeof createGen>;
  target: ReportCardsFixedInput;
  staleTarget: ReportCardsFixedInput;
  coTenantStaleGeneration: ReturnType<typeof createCoTenantGeneration>;
  coTenantGeneration: ReturnType<typeof createCoTenantGeneration>;
  coTenantAtXautBoundary: ReportCardsFixedInput;
  coTenantPastXautBoundary: ReportCardsFixedInput;
  coTenantAtWmBoundary: ReportCardsFixedInput;
  coTenantPastWmBoundary: ReportCardsFixedInput;
};

let fixtures: FixtureCache;

function buildFixtureCache(): FixtureCache {
  const { baseInputGenerationId: _baseInputGenerationId, ...wmInput } =
    makeV9FixedInput({ assetId: "wm-m0", clockSec: SOURCE_CLOCK_SEC });
  const input = normalizeFixedInput({
    ...wmInput,
    // XAUT-only generation fixtures need a complete wM provider inventory;
    // one positive Ethereum subtotal no longer suppresses its census.
    chainCirculatingById: {
      ...wmInput.chainCirculatingById,
      "wm-m0": {
        ...wmInput.chainCirculatingById["wm-m0"],
        Arbitrum: { current: 0, circulatingPrevDay: 0, circulatingPrevWeek: 0, circulatingPrevMonth: 0 },
        Base: { current: 0, circulatingPrevDay: 0, circulatingPrevWeek: 0, circulatingPrevMonth: 0 },
        Plume: { current: 0, circulatingPrevDay: 0, circulatingPrevWeek: 0, circulatingPrevMonth: 0 },
        Solana: { current: 0, circulatingPrevDay: 0, circulatingPrevWeek: 0, circulatingPrevMonth: 0 },
      },
    },
    activeAssetIds: ["wm-m0", "xaut-tether"],
    resolvedBlacklistStatuses: { "wm-m0": false, "xaut-tether": false },
    dexLiqMap: {
      ...wmInput.dexLiqMap,
      "xaut-tether": makeV9FixedInput({ assetId: "xaut-tether", clockSec: SOURCE_CLOCK_SEC }).dexLiqMap["xaut-tether"]!,
    },
  });
  const source = withClockAndAggregate(
    input,
    SOURCE_CLOCK_SEC,
    SOURCE_AGGREGATE_USD,
  );
  const acceptedFixture = acceptedGenerationFixture(source);
  const coTenantSource = withWmAggregate(
    source,
    WM_SOURCE_AGGREGATE_USD,
  );
  const xautBoundaryClockSec =
    SOURCE_CLOCK_SEC +
    XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC -
    XAUT_STALE_OBSERVATION_LAG_SEC;
  const wmBoundaryClockSec =
    SOURCE_CLOCK_SEC +
    REVIEWED_DEPLOYMENT_MAX_AGE_SEC +
    WM_FRESHNESS_OFFSET_SEC;
  const coTenantTarget = (
    clockSec: number,
  ): ReportCardsFixedInput =>
    withWmAggregate(
      withClockAndAggregate(source, clockSec, TARGET_AGGREGATE_USD),
      WM_TARGET_AGGREGATE_USD,
    );

  return {
    acceptedFixture,
    acceptedGeneration: createAcceptedGenerationFromFixture(acceptedFixture),
    target: withClockAndAggregate(
      source,
      SOURCE_CLOCK_SEC + 15 * 60,
      TARGET_AGGREGATE_USD,
    ),
    staleTarget: withClockAndAggregate(
      source,
      SOURCE_CLOCK_SEC + 10 + 45 * 60 + 1,
      TARGET_AGGREGATE_USD,
    ),
    coTenantStaleGeneration: createCoTenantGeneration(
      coTenantSource,
      XAUT_STALE_OBSERVATION_LAG_SEC,
    ),
    coTenantGeneration: createCoTenantGeneration(coTenantSource),
    coTenantAtXautBoundary: coTenantTarget(xautBoundaryClockSec),
    coTenantPastXautBoundary: coTenantTarget(xautBoundaryClockSec + 1),
    coTenantAtWmBoundary: coTenantTarget(wmBoundaryClockSec),
    coTenantPastWmBoundary: coTenantTarget(wmBoundaryClockSec + 1),
  };
}

describe("isolated Safety Score V9 supply attribution generation", () => {
  beforeAll(() => {
    fixtures = buildFixtureCache();
  });

  it("round-trips a complete content-addressed generation", () => {
    const generation = fixtures.acceptedGeneration;
    expect(roundTripGeneration(generation)).toEqual(generation);
    expect(generation.expectedAssetIds).toEqual(["xaut-tether"]);
    expect(generation.observedAssetIds).toEqual(["xaut-tether"]);
  });

  it.each(["retained", "missing-journal", "different-source"] as const)("defers without RPC and preserves original accepted evidence only with exact provenance (%s)", async (kind) => {
    const { sqlite, db } = createLatestSchemaSqlite();
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected RPC"));
    try {
      const fixture = fixtures.acceptedFixture;
      const record = createSupplyAttributionJournalV1(fixture.journalPayload);
      if (kind !== "missing-journal") await appendSupplyAttributionJournalV1(db, [record], fixture.completedAtSec);
      const nowSec = fixture.fixedInput.clockSec + 37 * 60;
      vi.setSystemTime(nowSec * 1_000);
      const source = kind === "different-source" ? { ...fixture.fixedInput, sourceGeneration: "different-source" } : fixture.fixedInput;
      const capture = await captureAttr(source, new Map(), undefined, {
        db, priorGeneration: fixtures.acceptedGeneration, deferredAssetIds: ["xaut-tether"],
      });
      const generation = createGen({ fixedInput: source, capture, capturedAtSec: nowSec });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(capture.performanceById).toEqual({});
      if (kind === "retained") {
        expect(capture.journalRecords).toEqual([record]);
        expect(generation.attributionById).toEqual(fixtures.acceptedGeneration.attributionById);
        expect(generation.outcomesById).toEqual(fixtures.acceptedGeneration.outcomesById);
        expect(generation.captureClockSec).toBe(fixtures.acceptedGeneration.captureClockSec);
        expect(generation.attributionById["xaut-tether"].observedAtSec).toBe(fixture.attribution.observedAtSec);
      } else {
        expect(generation.acceptedAssetIds).toEqual([]);
        expect(generation.outcomesById["xaut-tether"]).toMatchObject({
          status: "rejected",
          rejectionCode: kind === "missing-journal" ? "deployment-state-unavailable" : "observation-stale",
          failedRouteId: kind === "missing-journal" ? "supply-attribution-retained-journal-unavailable" : "supply-attribution-input-stale-for-reference",
        });
      }
    } finally { fetchSpy.mockRestore(); vi.useRealTimers(); sqlite.close(); }
  });

  it.each(["D1 read failed", "Malformed stored supply attribution journal JSON"])("isolates retention failure and still captures wM: %s", async (message) => {
    vi.useFakeTimers();
    const { sqlite, db } = createLatestSchemaSqlite();
    const load = vi.spyOn(attributionJournalStore, "loadSupplyAttributionJournalByIdV1").mockRejectedValue(new Error(message));
    const wm = vi.spyOn(wmObserver, "observeWmReviewedDeploymentUnitPartitionAttempt")
      .mockResolvedValue({ status: "rejected", rejectionCode: "deployment-state-unavailable", failedRouteId: null });
    try {
      const source = withWmAggregate(fixtures.acceptedFixture.fixedInput, WM_SOURCE_AGGREGATE_USD);
      vi.setSystemTime((source.clockSec + 37 * 60) * 1_000);
      const capture = await captureAttr(source, ETH_RPCS, undefined, { db, priorGeneration: fixtures.coTenantGeneration, deferredAssetIds: ["xaut-tether"] });
      expect(load).toHaveBeenCalledOnce();
      expect(wm).toHaveBeenCalledOnce();
      expect(capture.journalRecords.find((row) => row.assetId === "xaut-tether")).toMatchObject({
        rejectionCode: "deployment-state-unavailable", failedRouteId: "supply-attribution-retained-journal-unavailable",
      });
    } finally { load.mockRestore(); wm.mockRestore(); vi.useRealTimers(); sqlite.close(); }
  });

  it("requires a newer wM capture than the preceding :38 generation for the next :16 input", () => {
    const prior = fixtures.coTenantGeneration;
    const target = { ...fixtures.coTenantAtWmBoundary, clockSec: prior.captureClockSec + 38 * 60 };
    expect(diagnoseGenCompat(target, prior)).toBeNull();
    expect(applyGen(target, prior)).toMatchObject({ status: "applied", invalidAssetIds: ["wm-m0"], acceptedAssetIds: ["xaut-tether"] });
  });

  it("rejects malformed serialized generation cache values", () => {
    expect(() => parseGen("{")).toThrow("Malformed supply attribution generation cache");
    expect(() => parseGen(" ".repeat(SUPPLY_ATTRIBUTION_GENERATION_MAX_BYTES + 1))).toThrow("Supply attribution generation cache value is oversized");
  });

  function rejectedCohort(count: number) {
    const ids = Array.from({ length: count }, (_, i) => `asset-${String(i).padStart(3, "0")}`);
    const { generationId: _id, ...base } = fixtures.acceptedGeneration;
    const content = {
      ...base,
      expectedAssetIds: ids, observedAssetIds: ids, acceptedAssetIds: [], rejectedAssetIds: ids, attributionById: {},
      outcomesById: Object.fromEntries(ids.map((id) => [id, {
        status: "rejected" as const, rejectionCode: "deployment-state-unavailable" as const, failedRouteId: null,
        journalId: fixtures.acceptedGeneration.outcomesById["xaut-tether"].journalId,
      }])),
    };
    return { ...content, generationId: computeGenId(content) };
  }

  it("round-trips every asset at the shared cohort bound and rejects bound plus one", () => {
    const parsed = roundTripGeneration(rejectedCohort(SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS));
    expect(parsed.observedAssetIds).toHaveLength(SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS);
    expect(parsed.rejectedAssetIds).toEqual(parsed.expectedAssetIds);
    expect(() => parseGen(rejectedCohort(SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS + 1))).toThrow();
  });

  it("admits an expanded payload but rejects object and wire byte overflow", () => {
    const expanded = reparseWithId(fixtures.acceptedGeneration, { sourceGeneration: "s".repeat(200 * 1_024) });
    expect(roundTripGeneration(expanded).sourceGeneration).toBe(expanded.sourceGeneration);
    expect(() => reparseWithId(fixtures.acceptedGeneration, { sourceGeneration: "s".repeat(SUPPLY_ATTRIBUTION_GENERATION_MAX_BYTES) }))
      .toThrow(`exceeds ${SUPPLY_ATTRIBUTION_GENERATION_MAX_BYTES} bytes`);
  });

  it("runs assets serially and isolates a slow asset without dropping its peers", async () => {
    vi.useFakeTimers();
    try {
      let active = 0, maximum = 0;
      const assets = Array.from({ length: SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS }, (_, i) => i);
      const pending = runBudgeted(assets, async (index, signal) => {
        active++; maximum = Math.max(maximum, active);
        try {
          await sleepWithSignal(index === 0 ? SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.assetTimeoutMs * 2 : 10, signal);
          return index;
        } finally { active--; }
      });
      await vi.runAllTimersAsync();
      const results = await pending;
      expect(maximum).toBe(1);
      expect(active).toBe(0);
      expect(results).toHaveLength(assets.length);
      expect(results[0]).toEqual({ status: "rejected", reason: "asset-timeout" });
      expect(results.slice(1).every((r) => r.status === "completed")).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("rotates execution deterministically while preserving original result order", async () => {
    const assets = ["a", "b", "c", "d"];
    const orders: string[][] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const order: string[] = [];
      const results = await runBudgeted(assets, async (asset) => { order.push(asset); return asset; }, { startIndex: 6 });
      orders.push(order);
      expect(results).toEqual(assets.map((value) => ({ status: "completed", value })));
    }
    expect(orders).toEqual([["c", "d", "a", "b"], ["c", "d", "a", "b"]]);
  });

  it("finishes the quick cohort before backfill timeouts and leaves maturity waits last", async () => {
    vi.useFakeTimers();
    try {
      const assets = ["quick-a", "quick-b", "history-a", "history-b", "wm"];
      const order: string[] = [];
      let active = 0, maximum = 0;
      const start = Date.now();
      const pending = runBudgeted(assets, async (asset, signal) => {
        order.push(asset); active++; maximum = Math.max(maximum, active);
        try {
          await sleepWithSignal(asset.startsWith("quick") ? 10 : 60_000, signal);
          return asset;
        } finally { active--; }
      }, {
        startIndex: 3,
        assetPriority: (asset) => asset.startsWith("quick") ? 0 : asset === "wm" ? 2 : 1,
        executionWindow: { slotStartedAtSec: Math.floor(start / 1_000), deadlineMs: start + SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.publicationReserveMs + 30_030, minimumRemainingMs: 0 },
      });
      await vi.runAllTimersAsync();
      expect(order).toEqual(["quick-a", "quick-b", "history-b", "history-a"]);
      expect(await pending).toEqual([
        { status: "completed", value: "quick-a" },
        { status: "completed", value: "quick-b" },
        { status: "rejected", reason: "capture-window-clipped" },
        { status: "rejected", reason: "asset-timeout" },
        { status: "rejected", reason: "capture-window-exhausted" },
      ]);
      expect(maximum).toBe(1);
      expect(active).toBe(0);
      expect(Date.now() - start).toBe(30_030);
    } finally { vi.useRealTimers(); }
  });

  it("gives all ten cold assets first opportunity over consecutive buckets within the same deadline", async () => {
    vi.useFakeTimers();
    try {
      const assets = Array.from({ length: 10 }, (_, i) => i);
      const admitted = new Set<number>();
      let active = 0, maximum = 0;
      for (let bucket = 100; bucket < 110; bucket++) {
        const startedAtMs = Date.now();
        const observed: number[] = [];
        const pending = runBudgeted(assets, async (asset, signal, deadlineMs) => {
          active++; maximum = Math.max(maximum, active); observed.push(asset);
          expect(deadlineMs).toBe(startedAtMs + 100);
          try { await sleepWithSignal(60, signal); return asset; } finally { active--; }
        }, {
          startIndex: bucket,
          executionWindow: { slotStartedAtSec: Math.floor(startedAtMs / 1_000), deadlineMs: startedAtMs + SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.publicationReserveMs + 100, minimumRemainingMs: 0 },
        });
        await vi.runAllTimersAsync();
        const results = await pending;
        expect(observed).toEqual([bucket % 10, (bucket + 1) % 10]);
        expect(results[bucket % 10]).toEqual({ status: "completed", value: bucket % 10 });
        expect(results[(bucket + 1) % 10]).toEqual({ status: "rejected", reason: "capture-window-clipped" });
        expect(results.filter((r) => r.status === "completed")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected" && r.reason === "capture-window-exhausted")).toHaveLength(8);
        admitted.add(bucket % 10);
        expect(Date.now() - startedAtMs).toBe(100);
        expect(active).toBe(0);
      }
      expect(maximum).toBe(1);
      expect([...admitted].sort((a, b) => a - b)).toEqual(assets);
    } finally { vi.useRealTimers(); }
  });

  it("rejects invalid rotation indexes and handles an empty cohort", async () => {
    const observe = vi.fn();
    for (const startIndex of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(runBudgeted([0], observe, { startIndex })).rejects.toThrow("nonnegative safe integer");
    }
    expect(await runBudgeted([], observe, { startIndex: Number.MAX_SAFE_INTEGER })).toEqual([]);
    expect(observe).not.toHaveBeenCalled();
  });

  it("admits a wM maturity wait beyond the default asset timeout and exposes the clipped child deadline", async () => {
    vi.useFakeTimers();
    const startedAtMs = Date.now();
    try {
      const deadlines: number[] = [];
      const pending = runBudgeted(["ordinary", "wm-m0"], async (asset, signal, deadlineMs) => {
        deadlines.push(deadlineMs);
        await sleepWithSignal(asset === "wm-m0" ? 46_000 : 1_000, signal);
        return asset;
      }, {
        assetTimeoutMs: (asset) => asset === "wm-m0" ? SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.wmAssetTimeoutMs : SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.assetTimeoutMs,
        executionWindow: { slotStartedAtSec: Math.floor(startedAtMs / 1_000), deadlineMs: startedAtMs + 80_000, minimumRemainingMs: 0 },
      });
      await vi.runAllTimersAsync();
      expect(await pending).toEqual([{ status: "completed", value: "ordinary" }, { status: "completed", value: "wm-m0" }]);
      expect(deadlines).toEqual([startedAtMs + 30_000, startedAtMs + 65_000]);
      expect(Date.now() - startedAtMs).toBe(47_000);
    } finally { vi.useRealTimers(); }
  });

  it.each([1_476, 120_000])("distinguishes wM global clipping from its local deadline with %ims remaining", async (windowMs) => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const pending = runBudgeted(["wm-m0"], async (_asset, signal) => { await sleepWithSignal(180_000, signal); }, {
        assetTimeoutMs: () => SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.wmAssetTimeoutMs,
        executionWindow: { slotStartedAtSec: Math.floor(start / 1_000), deadlineMs: start + SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.publicationReserveMs + windowMs, minimumRemainingMs: 0 },
      });
      await vi.runAllTimersAsync();
      expect(await pending).toEqual([{ status: "rejected", reason: windowMs === 1_476 ? "capture-window-clipped" : "asset-timeout" }]);
      expect(Date.now() - start).toBe(Math.min(windowMs, 90_000));
    } finally { vi.useRealTimers(); }
  });

  it("does not turn parent cancellation into a published per-asset rejection", async () => {
    const controller = new AbortController();
    const error = new Error("lease-lost");
    await expect(runBudgeted([0, 1], async () => { controller.abort(error); throw error; }, { signal: controller.signal })).rejects.toBe(error);
    await expect(runBudgeted(Array.from({ length: SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS + 1 }), async () => 0))
      .rejects.toThrow("exceeds the bounded cohort");
  });

  it("publishes an accepted co-tenant with an exact rejection for the timed-out asset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SOURCE_CLOCK_SEC * 1_000);
    try {
      const input = withWmAggregate(fixtures.acceptedFixture.fixedInput, WM_SOURCE_AGGREGATE_USD);
      const accepted = fixtures.acceptedGeneration.attributionById["xaut-tether"];
      if (accepted.model !== "canonical-lock-mint-group-partition-v2") throw new Error("Expected XAUT fixture");
      vi.spyOn(xautObserver, "observeXautRepresentationGroupSupplyAttributionAttempt").mockResolvedValue({ status: "accepted", attribution: accepted });
      vi.spyOn(wmObserver, "observeWmReviewedDeploymentUnitPartitionAttempt").mockImplementation(async ({ signal }) => {
        await sleepWithSignal(SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.wmAssetTimeoutMs * 2, signal);
        return { status: "rejected", rejectionCode: "deployment-state-unavailable", failedRouteId: null };
      });
      const pending = captureAttr(input, ETH_RPCS);
      await vi.runAllTimersAsync();
      const generation = createGen({ fixedInput: input, capture: await pending, capturedAtSec: Math.floor(Date.now() / 1_000) });
      expect(generation.expectedAssetIds).toEqual(["wm-m0", "xaut-tether"]);
      expect(generation.observedAssetIds).toEqual(generation.expectedAssetIds);
      expect(generation.acceptedAssetIds).toEqual(["xaut-tether"]);
      expect(generation.outcomesById["wm-m0"]).toMatchObject({
        status: "rejected", rejectionCode: "deployment-state-unavailable", captureFailureReason: "asset-timeout",
      });
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it("records capture exhaustion as unavailable evidence without claiming observed skew", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SOURCE_CLOCK_SEC * 1_000);
    try {
      const input = { ...makeV9FixedInput({ assetId: "srusd-reservoir", clockSec: SOURCE_CLOCK_SEC }), chainCirculatingById: {} };
      const observer = vi.spyOn(economicObserver, "observeReviewedEconomicDeploymentPartitionAttempt");
      const capture = await captureAttr(input, undefined, undefined, {
        executionWindow: { slotStartedAtSec: SOURCE_CLOCK_SEC, deadlineMs: Date.now() + SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.publicationReserveMs, minimumRemainingMs: 0 },
      });
      expect(observer).not.toHaveBeenCalled();
      expect(capture.failureReasonById?.["srusd-reservoir"]).toBe("capture-window-exhausted");
      expect(capture.journalRecords.find((r) => r.assetId === "srusd-reservoir")).toMatchObject({
        rejectionCode: "deployment-state-unavailable", admissionCode: "supply-attribution.admission.rejected-upstream",
      });
      expect(createGen({ fixedInput: input, capture, capturedAtSec: SOURCE_CLOCK_SEC }).outcomesById["srusd-reservoir"]).toMatchObject({
        status: "rejected", rejectionCode: "deployment-state-unavailable", captureFailureReason: "capture-window-exhausted",
      });
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it.each([false, true])("retains timed-out prefix diagnostics with bounded hard failure=%s", async (hardFailure) => {
    vi.useFakeTimers();
    vi.setSystemTime(SOURCE_CLOCK_SEC * 1_000);
    try {
      const input = { ...makeV9FixedInput({ assetId: "srusd-reservoir", clockSec: SOURCE_CLOCK_SEC }), chainCirculatingById: {} };
      const diagnostic: SupplyAttributionAttemptDiagnostic = {
        observer: "layerzero-oft", sourceId: "srusd-ethereum-oft-escrow", laneId: "ethereum:berachain", chainId: "ethereum",
        providerOrigin: "https://rpc.example", method: "eth_getLogs", phase: "bootstrap-prefix",
        beforeCursor: "100", afterCursor: "101", targetCursor: "200", pinObservedAtSec: SOURCE_CLOCK_SEC, finalizedLagBlocks: 0,
        persisted: true, authenticatedCursorAdvanced: true, incompleteBootstrap: true, hardEvidenceFailure: false, failurePredicate: "history-incomplete",
      };
      const onBodyRead = vi.fn();
      const dwellirNative = createDwellirNativeCapability("native-test-key-placeholder");
      vi.spyOn(economicObserver, "observeReviewedEconomicDeploymentPartitionAttempt")
        .mockImplementation(async ({ onDiagnostic, onBodyRead: observeBody, signal, dwellirNative: observedNative }) => {
          expect(observedNative).toBe(dwellirNative);
          onDiagnostic?.(diagnostic);
          observeBody?.({ intakeBytes: 32, declaredBytes: null, limitBytes: 256 * 1024, outcome: "accepted" });
          if (hardFailure) {
            for (let i = 0; i < 128; i++) onDiagnostic?.({ ...diagnostic, persisted: false, authenticatedCursorAdvanced: false });
            onDiagnostic?.({ ...diagnostic, hardEvidenceFailure: true, failurePredicate: "packet-reconciliation-failed" });
            onDiagnostic?.({ ...diagnostic, persisted: false, authenticatedCursorAdvanced: false });
          }
          await sleepWithSignal(SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.assetTimeoutMs * 2, signal);
          return { status: "rejected", rejectionCode: "deployment-state-unavailable", failedRouteId: null };
        });
      const pending = captureAttr(input, ETH_RPCS, undefined, { onBodyRead, dwellirNative });
      await vi.runAllTimersAsync();
      const capture = await pending;
      expect(onBodyRead).toHaveBeenCalledExactlyOnceWith({ intakeBytes: 32, declaredBytes: null, limitBytes: 256 * 1024, outcome: "accepted" });
      expect(capture.journalRecords.find((r) => r.assetId === "srusd-reservoir")?.diagnosticLeaf)
        .toMatchObject({ predicate: hardFailure ? "packet-reconciliation-failed" : "history-incomplete" });
      const diagnostics = capture.diagnosticsById?.["srusd-reservoir"] ?? [];
      expect(diagnostics).toContainEqual(diagnostic);
      expect(diagnostics.length).toBeLessThanOrEqual(128);
      expect(diagnostics.some((r) => r.hardEvidenceFailure)).toBe(hardFailure);
      expect(capture.failureReasonById?.["srusd-reservoir"]).toBe("asset-timeout");
      expect(capture.journalRecords.find((r) => r.assetId === "srusd-reservoir")).toMatchObject({
        rejectionCode: "deployment-state-unavailable", admissionCode: "supply-attribution.admission.rejected-upstream",
      });
      const generation = createGen({ fixedInput: input, capture, capturedAtSec: Math.floor(Date.now() / 1_000) });
      expect(generation.outcomesById["srusd-reservoir"]).toMatchObject({
        status: "rejected", rejectionCode: "deployment-state-unavailable", captureFailureReason: "asset-timeout", diagnostics,
      });
      expect(roundTripGeneration(generation)).toEqual(generation);
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it("keeps the quick cohort ahead of wM across source buckets and retries", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      spyRejectingWmAndXaut(order);
      const interval = SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC;
      const baseBucket = Math.floor(SOURCE_CLOCK_SEC / interval);
      for (let bucket = baseBucket; bucket < baseBucket + 2; bucket++) {
        const input = { ...withWmAggregate(fixtures.acceptedFixture.fixedInput, WM_SOURCE_AGGREGATE_USD), clockSec: bucket * interval };
        for (let retry = 0; retry < 2; retry++) {
          order.length = 0;
          vi.setSystemTime((input.clockSec + 60 + retry) * 1_000);
          const capture = await captureAttr(input, ETH_RPCS);
          expect(order).toEqual(["xaut-tether", "wm-m0"]);
          expect(capture.journalRecords.map((r) => r.assetId)).toEqual(["xaut-tether", "wm-m0"]);
        }
      }
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it.each(["capture-window-clipped", "asset-timeout"] as const)(
    "promotes wM only for shared-window starvation, not %s as a local failure",
    async (reason) => {
      const order: string[] = [];
      try {
        spyRejectingWmAndXaut(order);
        const input = withWmAggregate(fixtures.acceptedFixture.fixedInput, WM_SOURCE_AGGREGATE_USD);
        const capture = await captureAttr(input, ETH_RPCS, undefined, {});
        capture.failureReasonById = { "wm-m0": reason };
        const capturedAtSec = Math.max(input.clockSec, Math.floor(Date.now() / 1_000), ...capture.journalRecords.map((r) => r.completedAtSec));
        const priorGeneration = roundTripGeneration(createGen({ fixedInput: input, capture, capturedAtSec }));
        expect(priorGeneration.outcomesById["wm-m0"]).toMatchObject({ captureFailureReason: reason });
        order.length = 0;
        await captureAttr(input, ETH_RPCS, undefined, { priorGeneration });
        expect(order).toEqual(reason === "capture-window-clipped" ? ["wm-m0", "xaut-tether"] : ["xaut-tether", "wm-m0"]);
      } finally { vi.restoreAllMocks(); }
    },
  );

  it.each([180_000, 1])("attempts every tier within N=cohort-size runs under sustained %ims exhaustion", async (windowMs) => {
    vi.useFakeTimers();
    try {
      const quickIds = ["xaut-tether", ...CENTRIFUGE_BURN_MINT_ASSET_IDS];
      const historyIds = [...REVIEWED_ECONOMIC_SUPPLY_PLANS.keys()];
      const canonicalIds = [...quickIds, ...historyIds, "wm-m0"];
      const input = {
        ...fixtures.acceptedFixture.fixedInput,
        activeAssetIds: canonicalIds,
        aggregateCirculatingById: Object.fromEntries(canonicalIds.map((id) => [id, { circulating: { peggedUSD: 1_000 }, observedAtSec: SOURCE_CLOCK_SEC }])),
        chainCirculatingById: {},
      };
      let order: string[] = [];
      const reject = async (assetId: string, signal?: AbortSignal) => {
        order.push(assetId);
        await sleepWithSignal(quickIds.includes(assetId) ? 1 : 180_000, signal);
        return { status: "rejected" as const, rejectionCode: "deployment-state-unavailable" as const, failedRouteId: null, rejectedSourceObservedAtSec: null };
      };
      vi.spyOn(xautObserver, "observeXautRepresentationGroupSupplyAttributionAttempt").mockImplementation(({ signal }) => reject("xaut-tether", signal));
      vi.spyOn(centrifugeObserver, "observeCentrifugeReviewedDeploymentUnitPartitionAttempt").mockImplementation(({ assetId, signal }) => reject(assetId, signal));
      vi.spyOn(economicObserver, "observeReviewedEconomicDeploymentPartitionAttempt").mockImplementation(({ assetId, signal }) => reject(assetId, signal));
      vi.spyOn(wmObserver, "observeWmReviewedDeploymentUnitPartitionAttempt").mockImplementation(({ signal }) => reject("wm-m0", signal));
      const attemptsByRun: string[][] = [];
      let priorGeneration: SafetyScoreV9SupplyAttributionGeneration | null = null;
      const bound = canonicalIds.length;
      for (let run = 0; run < bound * 2; run++) {
        let retryOrder: string[] | undefined;
        let nextGeneration: SafetyScoreV9SupplyAttributionGeneration | undefined;
        for (let retry = 0; retry < 2; retry++) {
          order = [];
          vi.setSystemTime((SOURCE_CLOCK_SEC + run * 900 + retry) * 1_000);
          const start = Date.now();
          const pending = captureAttr(input, ETH_RPCS, undefined, {
            priorGeneration,
            executionWindow: { slotStartedAtSec: Math.floor(start / 1_000), deadlineMs: start + SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.publicationReserveMs + windowMs, minimumRemainingMs: 0 },
          });
          await vi.runAllTimersAsync();
          const capture = await pending;
          expect(capture.journalRecords.map((r) => r.assetId)).toEqual(canonicalIds);
          expect(Object.values(capture.failureReasonById ?? {})).toContain("capture-window-exhausted");
          for (const id of order.filter((id) => historyIds.includes(id))) {
            expect(["asset-timeout", "capture-window-clipped"]).toContain(capture.failureReasonById?.[id]);
          }
          if (retryOrder) expect(order).toEqual(retryOrder);
          retryOrder = [...order];
          nextGeneration = roundTripGeneration(createGen({ fixedInput: input, capture, capturedAtSec: Math.floor(Date.now() / 1_000) }));
        }
        attemptsByRun.push(retryOrder!);
        priorGeneration = nextGeneration!;
        if (run === 0 && windowMs === 180_000) {
          expect(retryOrder!.slice(0, quickIds.length).sort()).toEqual([...quickIds].sort());
          expect(retryOrder).not.toContain("wm-m0");
        }
        if (run >= bound - 1) expect([...new Set(attemptsByRun.slice(-bound).flat())].sort()).toEqual([...canonicalIds].sort());
      }
      if (windowMs === 180_000) {
        expect([...new Set(attemptsByRun.slice(0, 2).flat())].sort()).toEqual([...canonicalIds].sort());
        expect(attemptsByRun[1]).toContain("wm-m0");
      }
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  }, 60_000);

  it("re-derives accepted raw observations against the current aggregate", () => {
    const applied = applyGen(fixtures.target, fixtures.acceptedGeneration);
    expect(applied.status).toBe("applied");
    if (applied.status !== "applied") throw new Error(applied.reason);
    const attribution = applied.fixedInput.safetyScoreV9SupplyAttributionById["xaut-tether"]!;
    expect(attribution.model).toBe("canonical-lock-mint-group-partition-v2");
    if (attribution.model !== "canonical-lock-mint-group-partition-v2") throw new Error("Unexpected attribution model");
    expect(attribution.canonical.currentSupplyUsd + attribution.representationGroup.currentSupplyUsd).toBeCloseTo(TARGET_AGGREGATE_USD, 6);
  });

  it("drops only the asset whose observation aged out of its own window", () => {
    const generation = fixtures.coTenantStaleGeneration;
    expect(generation.acceptedAssetIds).toEqual(["wm-m0", "xaut-tether"]);
    expect(applyGen(fixtures.coTenantAtXautBoundary, generation)).toMatchObject({
      status: "applied", acceptedAssetIds: ["wm-m0", "xaut-tether"], invalidAssetIds: [],
    });
    const xautAgedOut = applyGen(fixtures.coTenantPastXautBoundary, generation);
    expect(xautAgedOut).toMatchObject({
      status: "applied", generationId: generation.generationId, acceptedAssetIds: ["wm-m0"], rejectedAssetIds: [], invalidAssetIds: ["xaut-tether"],
    });
    if (xautAgedOut.status !== "applied") throw new Error(xautAgedOut.reason);
    expect(Object.keys(xautAgedOut.fixedInput.safetyScoreV9SupplyAttributionById)).toEqual(["wm-m0"]);
  });

  it("carries the last admitted packets through one further consumer cycle, then falls back (10.26)", () => {
    const admitted = applyGen(fixtures.coTenantAtXautBoundary, fixtures.coTenantStaleGeneration);
    const lastAdmitted = buildLastAdmitted(admitted, null)!;
    expect(Object.keys(lastAdmitted.attributionById)).toEqual(["wm-m0", "xaut-tether"]);
    expect(parseLastAdmitted(JSON.stringify(lastAdmitted))).toEqual(lastAdmitted);
    expect(parseLastAdmitted("{\"schemaVersion\":2}")).toBeNull();

    const carried = applyGen(fixtures.coTenantPastXautBoundary, fixtures.coTenantStaleGeneration, lastAdmitted);
    expect(carried).toMatchObject({
      status: "applied", acceptedAssetIds: ["wm-m0"], invalidAssetIds: ["xaut-tether"], carriedForwardAssetIds: ["xaut-tether"],
    });
    expect(carried.fixedInput.safetyScoreV9SupplyAttributionById["xaut-tether"]).toMatchObject({
      carriedForwardFromGenerationId: lastAdmitted.generationId,
    });
    expect(carried.fixedInput.safetyScoreV9SupplyAttributionById["wm-m0"]).not.toHaveProperty("carriedForwardFromGenerationId");

    expect(applyGen(fixtures.coTenantAtXautBoundary, null, lastAdmitted)).toMatchObject({
      status: "unavailable", carriedForwardAssetIds: ["wm-m0", "xaut-tether"],
    });
    const expired = applyGen(
      { ...fixtures.coTenantAtXautBoundary, clockSec: fixtures.coTenantAtXautBoundary.clockSec + 2 * 3600 }, null, lastAdmitted,
    );
    expect(expired).toMatchObject({ status: "unavailable", carriedForwardAssetIds: [] });
    expect(expired.fixedInput.safetyScoreV9SupplyAttributionById).toEqual({});
  });

  it("re-applies generations using every wM leg's 1800s bound while retaining XAUT's override", () => {
    expect(XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC).toBe(3_600);
    const generation = fixtures.coTenantGeneration;
    const xautAgeSec = SOURCE_CLOCK_SEC + REVIEWED_DEPLOYMENT_MAX_AGE_SEC + WM_FRESHNESS_OFFSET_SEC + 1 - (SOURCE_CLOCK_SEC - XAUT_OBSERVATION_LAG_SEC);
    expect(xautAgeSec).toBeGreaterThan(REVIEWED_DEPLOYMENT_MAX_AGE_SEC);
    expect(xautAgeSec).toBeLessThanOrEqual(XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC);

    expect(applyGen(fixtures.coTenantAtWmBoundary, generation)).toMatchObject({
      status: "applied", acceptedAssetIds: ["wm-m0", "xaut-tether"], invalidAssetIds: [],
    });
    expect(applyGen(fixtures.coTenantPastWmBoundary, generation)).toMatchObject({
      status: "applied", acceptedAssetIds: ["xaut-tether"], rejectedAssetIds: [], invalidAssetIds: ["wm-m0"],
    });
  });

  it("fails closed when a generation ages beyond its observation window", () => {
    const applied = applyGen(fixtures.staleTarget, fixtures.acceptedGeneration);
    expect(applied).toMatchObject({ status: "incompatible", generationId: fixtures.acceptedGeneration.generationId, reason: "generation-stale" });
    expect(applied.fixedInput.safetyScoreV9SupplyAttributionById).toEqual({});
  });

  it("keeps complete generations compatible across the producer schedule beat", () => {
    const target = withClockAndAggregate(fixtures.acceptedFixture.fixedInput, SOURCE_CLOCK_SEC + 39 * 60, TARGET_AGGREGATE_USD);
    expect(isGenCompat(target, fixtures.acceptedGeneration)).toBe(true);
    expect(applyGen(target, fixtures.acceptedGeneration)).toMatchObject({ status: "applied", acceptedAssetIds: ["xaut-tether"] });
  });

  it("applies the verified subset when the expectation set drifts between capture and consume", () => {
    const generation = fixtures.acceptedGeneration;
    const target = withWmAggregate(fixtures.target, WM_TARGET_AGGREGATE_USD);
    expect(generation.expectedAssetIds).toEqual(["xaut-tether"]);
    expect(safetyScoreV9SupplyAttributionExpectedAssetIds(target)).toEqual(["wm-m0", "xaut-tether"]);
    expect(diagnoseGenCompat(target, generation)).toBeNull();
    const applied = applyGen(target, generation);
    expect(applied).toMatchObject({ status: "applied", acceptedAssetIds: ["xaut-tether"], supersededAssetIds: [], invalidAssetIds: [] });
    expect(Object.keys(applied.fixedInput.safetyScoreV9SupplyAttributionById)).toEqual(["xaut-tether"]);
  });

  it("applies a generation captured under an earlier registry fingerprint", () => {
    const { baseInputGenerationId: _id, ...withoutBaseIdentity } = fixtures.target;
    const rotatedRegistry = normalizeFixedInput({ ...withoutBaseIdentity, registryFingerprint: "f".repeat(64) });
    expect(diagnoseGenCompat(rotatedRegistry, fixtures.acceptedGeneration)).toBeNull();
    expect(applyGen(rotatedRegistry, fixtures.acceptedGeneration)).toMatchObject({
      status: "applied", acceptedAssetIds: ["xaut-tether"], invalidAssetIds: [],
    });
  });

  it("reports exact compatibility reasons before applying a generation", () => {
    const generation = fixtures.acceptedGeneration;
    const expectedAssetMismatch = Object.fromEntries(
      Object.entries(fixtures.target).map(([key, value]) => {
        if (Array.isArray(value)) return [key, value.filter((entry) => entry !== "xaut-tether")];
        if (value && typeof value === "object" && "xaut-tether" in value) {
          const { "xaut-tether": _dropped, ...rest } = value as Record<string, unknown>;
          return [key, rest];
        }
        return [key, value];
      }).filter(([key]) => key !== "baseInputGenerationId"),
    ) as typeof fixtures.target;

    expect(diagnoseGenCompat(expectedAssetMismatch, generation)).toBeNull();
    expect(applyGen(expectedAssetMismatch, generation)).toMatchObject({ status: "applied", acceptedAssetIds: [], supersededAssetIds: ["xaut-tether"] });
    expect(diagnoseGenCompat({ ...fixtures.target, clockSec: generation.sourceClockSec - 1 }, generation)).toBe("source-clock-after-fixed-input");
    expect(diagnoseGenCompat(fixtures.acceptedFixture.fixedInput, generation, generation.captureClockSec - 1)).toBe("capture-clock-after-consumer");
    expect(isGenCompat(expectedAssetMismatch, generation)).toBe(true);
  });

  it("clears attribution when no generation is available", () => {
    const applied = applyGen(fixtures.target, null);
    expect(applied).toMatchObject({ status: "unavailable", generationId: null, reason: "generation-missing" });
    expect(applied.fixedInput.safetyScoreV9SupplyAttributionById).toEqual({});
  });

  it.each(["applied", "unavailable", "incompatible"] as const)(
    "shallow-composes %s attribution without copying the authoritative base",
    (status) => {
      const input = status === "incompatible" ? fixtures.staleTarget : fixtures.target;
      const before = stableJsonStringifyV1(input);
      const result = applyGen(input, status === "unavailable" ? null : fixtures.acceptedGeneration);
      expect(result.status).toBe(status);
      expect(result.fixedInput).not.toBe(input);
      for (const key of Object.keys(input) as Array<keyof typeof input>) {
        if (key !== "safetyScoreV9SupplyAttributionById") expect(Reflect.get(result.fixedInput, key)).toBe(input[key]);
      }
      expect(stableJsonStringifyV1(input)).toBe(before);
      expect(result.fixedInput.baseInputGenerationId).toBe(input.baseInputGenerationId);
    },
  );

  it("keeps both capture cadences under one 15-minute grid step", () => {
    const accepted = fixtures.acceptedGeneration;
    expect(nextDueAtSec(accepted)).toBe(accepted.capturedAtSec + 12 * 60);
    const rejected = reparseWithId(accepted, {
      acceptedAssetIds: [], rejectedAssetIds: ["xaut-tether"], attributionById: {},
      outcomesById: {
        "xaut-tether": { status: "rejected", rejectionCode: "transparency-stale", failedRouteId: null, journalId: accepted.outcomesById["xaut-tether"]!.journalId },
      },
    });
    expect(nextDueAtSec(rejected)).toBe(rejected.capturedAtSec + 14 * 60);
  });

  it("rejects malformed journal references even when the generation hash is recomputed", () => {
    expect(() => reparseWithId(fixtures.acceptedGeneration, {
      outcomesById: { "xaut-tether": { ...fixtures.acceptedGeneration.outcomesById["xaut-tether"]!, journalId: "not-a-content-addressed-journal-id" } },
    })).toThrow(/journalId/);
  });

  it("rejects journal provenance that is not bound to the accepted capture", () => {
    const mismatches: Array<[string, Partial<SupplyAttributionJournalV1Payload>, RegExp]> = [
      ["base input", { baseInputGenerationId: `report-cards-input:v1:${"f".repeat(64)}` }, /source identity mismatch/],
      ["source generation", { sourceGeneration: "report-cards:v8:other" }, /source identity mismatch/],
      ["registry", { registryFingerprint: "f".repeat(64) }, /source identity mismatch/],
      ["observer source", { sourceId: "centrifuge.reviewed-deployment-unit-partition.v1", sourceOriginClass: "onchain-observation" }, /source identity mismatch/],
      ["accepted content", { contentSha256: "f".repeat(64) }, /accepted provenance mismatch/],
    ];
    for (const [label, overrides, error] of mismatches) {
      expect(() => createAcceptedGenerationFromFixture(fixtures.acceptedFixture, overrides), label).toThrow(error);
    }
  });

  it("rejects an accepted journal without the matching accepted attribution", () => {
    expect(() => createAcceptedGenerationFromFixture(fixtures.acceptedFixture, {}, { attributionById: {} })).toThrow(/journal outcome mismatch/);
  });

  it("carries the census projection and its binding onto the applied fixed input without moving the base generation", () => {
    const fixture = fixtures.acceptedFixture;
    const packet = censusPacket(fixture.fixedInput.clockSec);
    const binding = censusBinding(fixture);
    const generation = createAcceptedGenerationFromFixture(fixture, {}, { deploymentSupplyCensus: { byId: { "xaut-tether": packet }, binding } });
    expect(roundTripGeneration(generation).deploymentSupplyCensusById).toEqual({ "xaut-tether": packet });

    const consumerInput = withClockAndAggregate(fixture.fixedInput, SOURCE_CLOCK_SEC + 300, SOURCE_AGGREGATE_USD);
    const application = applyGen(consumerInput, generation);
    expect(application.status).toBe("applied");
    expect(application.fixedInput.safetyScoreV9DeploymentSupplyCensusById).toEqual({ "xaut-tether": packet });
    expect(application.fixedInput.safetyScoreV9DeploymentSupplyCensusBinding).toEqual(binding);
    expect(deriveNativeV9BaseInputGenerationId({
      ...fixture.fixedInput, safetyScoreV9DeploymentSupplyCensusById: { "xaut-tether": packet }, safetyScoreV9DeploymentSupplyCensusBinding: binding,
    } as never)).toBe(deriveNativeV9BaseInputGenerationId(fixture.fixedInput as never));

    const withoutCensus = createAcceptedGenerationFromFixture(fixture);
    expect(computeGenId(generation)).not.toBe(computeGenId(withoutCensus));
    const bare = applyGen(consumerInput, withoutCensus);
    expect(bare.status).toBe("applied");
    expect(Object.keys(bare.fixedInput)).not.toContain("safetyScoreV9DeploymentSupplyCensusById");
  });

  it("refuses an unpaired, empty or foreign census binding at capture", () => {
    const fixture = fixtures.acceptedFixture;
    const packet = censusPacket(fixture.fixedInput.clockSec);
    const binding = censusBinding(fixture);
    const create = (deploymentSupplyCensus: unknown) => createAcceptedGenerationFromFixture(fixture, {}, { deploymentSupplyCensus });

    expect(() => create({ byId: { "xaut-tether": packet } })).toThrow(/travel together/);
    expect(() => create({ binding })).toThrow(/travel together/);
    expect(() => create({ byId: {}, binding })).toThrow(/at least one packet/);
    expect(() => create({ byId: { "xaut-tether": packet }, binding: { ...binding, registryFingerprint: "f".repeat(64) } }))
      .toThrow(/must name this generation's registry and base input/);
    expect(() => create({ byId: { "xaut-tether": packet }, binding: { ...binding, sourceBaseInputGenerationId: `report-cards-input:v1:${"f".repeat(64)}` } }))
      .toThrow(/must name this generation's registry and base input/);
  });
});
