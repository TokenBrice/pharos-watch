import { computePegScore } from "@shared/lib/peg-score";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type { DepegEvent } from "@shared/types/peg";
import type { DepegAuditVerdict } from "@shared/types/depeg-audit";
import { isPegScoreExcludedAuditVerdict } from "@shared/lib/depeg-audit";
import { describe, expect, it } from "vitest";
import { normalizeFixedInput, parseReportCardsFixedInputCacheValue, type ReportCardsFixedInput } from "../report-cards-fixed-input";
import {
  buildReportCardsFixedInputCacheEntry,
  createReportCardsFixedInput,
  type ReportCardsFixedInputDraft,
} from "../../test-helpers/report-cards-fixed-input";
import { buildSafetyScoreV9Candidate } from "../safety-score-v9/candidate";
import { buildSafetyScoreV9BaselineExtension, type V9ExtensionRegistryMeta } from "../safety-score-v9/extension";
import {
  buildSafetyScoreV9PegProvenanceSeedCacheEntry,
  buildSafetyScoreV9PegProvenanceSummary,
  captureSafetyScoreV9PegProvenanceById,
  parseSafetyScoreV9PegProvenanceSeed,
  projectSafetyScoreV9PegScoreResult,
  SafetyScoreV9PegProvenanceSummarySchema,
} from "../safety-score-v9/peg-provenance";
import { createSafetyScoreV9FullRegistryInput, FULL_REGISTRY_CLOCK_SEC } from "./fixtures/safety-score-v9-full-registry-input";
import {
  event,
  legacyEvents,
  pegSummary as buildPegSummary,
  replayProvenance as identityReplayProvenance,
  replayProvenance as buildReplayProvenance,
} from "./safety-score-v9-peg-provenance.test-support";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { compileSafetyScoreV9FactSetFromFixedInput } from "../safety-score-v9/fact-set";
import { buildPeg, deriveSafetyScoreV9PegScore, buildSupply } from "../safety-score-v9/fact-set-peg-supply";
import { makeV9Extension, makeV9FixedInput, makeV9TwoAssetFixedInput } from "../../test-helpers/v9-fixed-input";
import { factBuilderContext } from "./safety-score-v9-fact-builders.test-support";
import { SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } from "@shared/lib/supply";
import { getPegReferenceEvidence } from "../safety-score-v9/reference-evidence";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { buildPegReference } from "../safety-score-v9/extension-peg-reference";

const DAY_SEC = 86_400;
const CLOCK_SEC = 1_784_869_388;
const TRACKING_START_SEC = 1_730_419_200;
const ASSET_ID = "usdg-paxos";

const replayProvenance = (confidence: "high" | "medium" | "low", providers?: string[]) =>
  buildReplayProvenance(CLOCK_SEC, confidence, providers);

function auditProvenance(
  auditVerdict: DepegAuditVerdict,
  confidenceTier: "high" | "medium" | "low",
): NonNullable<DepegEvent["provenance"]> {
  return {
    confidenceTier,
    auditVerdict,
    pegScoreEligible: !isPegScoreExcludedAuditVerdict(auditVerdict),
    updatedAt: CLOCK_SEC - DAY_SEC,
  };
}

function expectedFor(
  events: readonly DepegEvent[],
  trackingStartSec: number | null = TRACKING_START_SEC,
) {
  return projectSafetyScoreV9PegScoreResult(
    computePegScore([...events], trackingStartSec, CLOCK_SEC),
  );
}

const pegSummary = (events: readonly DepegEvent[]) =>
  buildPegSummary(events, CLOCK_SEC, TRACKING_START_SEC, "6.098");

function build(
  events: readonly DepegEvent[],
  options: {
    assetId?: string;
    trackingStartSec?: number | null;
    expected?: ReturnType<typeof expectedFor>;
  } = {},
) {
  const trackingStartSec =
    options.trackingStartSec === undefined
      ? TRACKING_START_SEC
      : options.trackingStartSec;
  return buildSafetyScoreV9PegProvenanceSummary({
    assetId: options.assetId ?? ASSET_ID,
    events,
    trackingStartSec,
    clockSec: CLOCK_SEC,
    expectedLegacyInclusive:
      options.expected ?? expectedFor(events, trackingStartSec),
  });
}

const USDG_LEGACY_EVENTS = legacyEvents();

describe("Safety Score V9 peg provenance", () => {
  it.each([false, true])("seals blind coverage without counting an unadmitted incident (explicit: %s)", (explicit) => {
    const assetId = "idrt-rupiah-token";
    const clockSec = 1_795_000_000;
    const retained = event({
      id: 90769, stablecoinId: assetId, symbol: "IDRT", pegType: "peggedIDR", source: "live",
      startedAt: explicit ? 1_786_414_400 : 1_786_241_817,
      endedAt: explicit ? 1_786_416_400 : 1_786_248_132,
      peakDeviationBps: -249, priceCoverage: null,
      ...(explicit ? { admittedCoverage: [] } : {}),
    });
    const trackingStartSec = clockSec - 120 * DAY_SEC;
    const makeSummary = (events: DepegEvent[]) => buildSafetyScoreV9PegProvenanceSummary({
      assetId, events, trackingStartSec, clockSec, pegCurrency: "IDR",
      expectedLegacyInclusive: projectSafetyScoreV9PegScoreResult(computePegScore(events, trackingStartSec, clockSec, "IDR")),
    });
    const summary = makeSummary([retained]);
    expect(summary).toMatchObject({ eventCount: 0, legacyInclusive: { result: { eventCount: 0 } },
      verifiedOnlyDiagnostic: { result: { eventCount: 0 } } });
    expect(summary.eventSetSha256).not.toBe(makeSummary([]).eventSetSha256);
    const { sourceGeneration, baseInputGenerationId, methodologyVersion } = singleAssetFixedInput(publicationEvents());
    const entry = buildSafetyScoreV9PegProvenanceSeedCacheEntry({
      sourceGeneration, clockSec, pegProvenanceById: { [assetId]: summary },
      safetyScoreIdentity: { model: "v9-input", schemaVersion: 1, methodologyVersion, evaluationBuildDigest: DIGEST,
        baseInputGenerationId, publicationGenerationId: sourceGeneration },
    });
    expect(parseSafetyScoreV9PegProvenanceSeed(entry.value).pegProvenanceById[assetId]).toEqual(summary);
  });

  it("projects summary and score results to identical narrow bytes", () => {
    const summary = pegSummary(USDG_LEGACY_EVENTS);
    const result = computePegScore(USDG_LEGACY_EVENTS, TRACKING_START_SEC, CLOCK_SEC);
    const projected = projectSafetyScoreV9PegScoreResult(summary);
    expect(JSON.stringify(projected)).toBe(JSON.stringify(projectSafetyScoreV9PegScoreResult(result)));
    expect(Object.keys(projected)).toHaveLength(9);
    expect(projected).not.toHaveProperty("id");
    expect(projected).not.toHaveProperty("scoredEventCount");
  });

  it("keeps the USDG-shaped legacy-inclusive score unchanged and isolates the backfill-excluded scenario", () => {
    const before = structuredClone(USDG_LEGACY_EVENTS);
    const summary = build(USDG_LEGACY_EVENTS);

    expect(summary.legacyInclusive).toMatchObject({
      disposition: "score-preserving",
      result: {
        pegScore: 97,
        eventCount: 13,
        scoredEventCount: 13,
        worstDeviationBps: 6544,
      },
    });
    expect(summary.classes["legacy-backfill-unprovenanced"]).toEqual({
      eventCount: 13,
      worstDeviationBps: 6544,
      latestEventAtSec: 1740769483,
    });
    expect(summary.hasUnprovenancedLegacyBackfill).toBe(true);
    expect(summary.verifiedOnlyDiagnostic).toMatchObject({
      disposition: "diagnostic-only",
      result: { pegScore: 100, eventCount: 0 },
    });
    expect(summary.eventSetSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(summary.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(USDG_LEGACY_EVENTS).toEqual(before);
  });

  it("classifies every evidence class and omits only legacy backfill from the diagnostic", () => {
    const baseStart = CLOCK_SEC - 30 * DAY_SEC;
    const events = [
      event({ id: 1, startedAt: baseStart, peakDeviationBps: -200, provenance: replayProvenance("high") }),
      event({ id: 2, startedAt: baseStart + DAY_SEC, peakDeviationBps: 300, provenance: replayProvenance("medium") }),
      event({ id: 3, startedAt: baseStart + 2 * DAY_SEC, peakDeviationBps: -400, provenance: replayProvenance("low") }),
      event({ id: 4, startedAt: baseStart + 3 * DAY_SEC, peakDeviationBps: 500 }),
      event({
        id: 5,
        startedAt: baseStart + 4 * DAY_SEC,
        peakDeviationBps: -600,
        source: "live",
        confirmationSources: "temporal:15m+defillama-confirm",
      }),
      event({
        id: 6,
        startedAt: baseStart + 5 * DAY_SEC,
        peakDeviationBps: 700,
        source: "live",
      }),
      event({
        id: 7,
        startedAt: baseStart + 6 * DAY_SEC,
        peakDeviationBps: -800,
        source: "live",
        provenance: auditProvenance("false_positive", "medium"),
      }),
    ];

    const summary = build(events);

    expect(Object.fromEntries(
      Object.entries(summary.classes).map(([key, value]) => [key, value.eventCount]),
    )).toEqual({
      "provenance-high": 1,
      "provenance-medium": 1,
      "provenance-low": 1,
      "legacy-backfill-unprovenanced": 1,
      "live-confirmed": 1,
      "legacy-live-unprovenanced": 1,
      "audit-excluded": 1,
    });
    expect(summary.legacyInclusive.result.eventCount).toBe(7);
    expect(summary.legacyInclusive.result.scoredEventCount).toBe(6);
    expect(summary.verifiedOnlyDiagnostic.result.eventCount).toBe(6);
    expect(summary.verifiedOnlyDiagnostic.result.scoredEventCount).toBe(5);
    expect(summary.verifiedOnlyDiagnostic.omittedClasses).toEqual([
      "legacy-backfill-unprovenanced",
    ]);
  });

  it("accepts the erratum's verdict-only quarantine of a live event as audit-excluded", () => {
    // docs/runbooks/depeg-artifact-removal.md: the input-corruption erratum
    // records only an excluding audit verdict on a live event that had no
    // replay provenance (production 2026-10-30, CEUR 90775 and three others).
    const quarantined = event({
      id: 51,
      startedAt: CLOCK_SEC - 10 * DAY_SEC,
      peakDeviationBps: -900,
      source: "live",
      // The production public provenance JSON of the quarantined rows.
      provenance: JSON.parse('{"auditVerdict":"disputed"}') as NonNullable<DepegEvent["provenance"]>,
    });
    const dated = event({
      id: 53,
      startedAt: CLOCK_SEC - 9 * DAY_SEC,
      peakDeviationBps: -700,
      source: "live",
      provenance: { sourceKind: "live", auditVerdict: "disputed", updatedAt: CLOCK_SEC - DAY_SEC },
    });

    const summary = build([quarantined, dated]);

    expect(summary.classes["audit-excluded"].eventCount).toBe(2);
    expect(summary.legacyInclusive.result.scoredEventCount).toBe(0);
  });

  it("still rejects a verdict-only quarantine dated after the scoring clock", () => {
    const future = event({
      id: 54,
      startedAt: CLOCK_SEC - 9 * DAY_SEC,
      peakDeviationBps: -700,
      source: "live",
      provenance: { auditVerdict: "disputed", updatedAt: CLOCK_SEC + 1 },
    });

    expect(() => build([future])).toThrow(/partial provenance/);
  });

  it.each([
    { label: "a non-excluding verdict", source: "live" as const, auditVerdict: "confirmed" as const },
    { label: "a backfill event", source: "backfill" as const, auditVerdict: "disputed" as const },
  ])("still rejects verdict-only provenance on $label", ({ source, auditVerdict }) => {
    const partial = event({
      id: 52,
      startedAt: CLOCK_SEC - 10 * DAY_SEC,
      peakDeviationBps: -900,
      source,
      provenance: { sourceKind: source, auditVerdict, updatedAt: CLOCK_SEC - DAY_SEC },
    });

    expect(() => build([partial])).toThrow(/partial provenance/);
  });

  it("canonicalizes event and provider ordering while content-binding material changes", () => {
    const first = event({
      id: 11,
      startedAt: CLOCK_SEC - 20 * DAY_SEC,
      peakDeviationBps: -250,
      provenance: replayProvenance("medium", ["provider-b", "provider-a"]),
    });
    const second = event({
      id: 12,
      startedAt: CLOCK_SEC - 10 * DAY_SEC,
      peakDeviationBps: 550,
      source: "live",
      confirmationSources: "temporal:15m",
    });
    const ordered = build([first, second]);
    const shuffled = build([
      second,
      {
        ...first,
        provenance: replayProvenance("medium", ["provider-a", "provider-b"]),
      },
    ]);
    const changedEvents = [{ ...first, peakDeviationBps: -251 }, second];
    const changed = build(changedEvents);

    expect(shuffled).toEqual(ordered);
    expect(changed.eventSetSha256).not.toBe(ordered.eventSetSha256);
    expect(changed.contentSha256).not.toBe(ordered.contentSha256);
  });

  it("uses only events intersecting the fixed-clock score window", () => {
    const beforeCoverage = event({
      id: 21,
      startedAt: TRACKING_START_SEC - 2 * DAY_SEC,
      endedAt: TRACKING_START_SEC,
      peakDeviationBps: -9_000,
    });
    const observed = event({
      id: 22,
      startedAt: TRACKING_START_SEC + DAY_SEC,
      peakDeviationBps: -250,
    });
    const summary = build([beforeCoverage, observed]);
    const observedOnly = build([observed]);

    expect(summary.eventCount).toBe(1);
    expect(summary.eventSetSha256).toBe(observedOnly.eventSetSha256);
    expect(summary.contentSha256).toBe(observedOnly.contentSha256);
    expect(summary.legacyInclusive.result).toEqual(observedOnly.legacyInclusive.result);
  });

  it("binds legacy direction metadata without changing the signed-peak score", () => {
    const inconsistentDirection = event({
      id: 23,
      startedAt: TRACKING_START_SEC + DAY_SEC,
      peakDeviationBps: -250,
      direction: "above",
    });
    const correctedDirection = { ...inconsistentDirection, direction: "below" as const };

    const inconsistent = build([inconsistentDirection]);
    const corrected = build([correctedDirection]);

    expect(inconsistent.legacyInclusive.result).toEqual(corrected.legacyInclusive.result);
    expect(inconsistent.eventSetSha256).not.toBe(corrected.eventSetSha256);
    expect(inconsistent.classes["legacy-backfill-unprovenanced"].eventCount).toBe(1);
  });

  it("captures compact summaries without retaining raw event fields", () => {
    const captured = captureSafetyScoreV9PegProvenanceById(
      {
        clockSec: CLOCK_SEC,
        pegDataById: { [ASSET_ID]: pegSummary(USDG_LEGACY_EVENTS) },
      },
      {
        clockSec: CLOCK_SEC,
        eventsByCoin: new Map([[ASSET_ID, USDG_LEGACY_EVENTS]]),
      },
    );
    const serialized = JSON.stringify(captured);

    expect(captured[ASSET_ID]).toMatchObject({
      assetId: ASSET_ID,
      eventCount: 13,
      legacyInclusive: { result: { pegScore: 97 } },
    });
    expect(serialized).not.toContain('"events"');
    expect(serialized).not.toContain('"startPrice"');
    expect(serialized).not.toContain('"peakPrice"');
    expect(serialized).not.toContain('"recoveryPrice"');
    expect(serialized).not.toContain('"confirmationSources"');
  });

  it("captures projected recovery rows and retains verified empty repairs in the event digest", () => {
    const closed = event({ id: 55, startedAt: CLOCK_SEC - DAY_SEC, peakDeviationBps: -300, source: "live" });
    const projected: DepegEvent = {
      ...closed, analyticRecoveryAt: null, onsetBasis: "peer-relative", onsetQuoteDomain: "usd", peakBasis: "peer-relative",
      onsetQuoteFromLaterFragment: true, peakPeerMedianUsd: 1, peakReview: "unverified", retired: true,
    };
    const repaired: DepegEvent = {
      ...projected, id: 56, disposition: "repaired", admittedCoverage: [], provenance: { pegScoreEligible: false },
    };
    const capture = (events: DepegEvent[]) => captureSafetyScoreV9PegProvenanceById(
      { clockSec: CLOCK_SEC, pegDataById: { [ASSET_ID]: pegSummary(events) } },
      { clockSec: CLOCK_SEC, eventsByCoin: new Map([[ASSET_ID, events]]) },
    )[ASSET_ID]!;

    const ordinary = capture([closed]);
    expect(capture([projected])).toEqual(ordinary);
    const withRepair = capture([projected, repaired]);
    expect(withRepair.legacyInclusive.result).toEqual(ordinary.legacyInclusive.result);
    expect(withRepair.eventSetSha256).not.toBe(ordinary.eventSetSha256);
    expect(() => capture([projected, { ...repaired, admittedCoverage: undefined }])).toThrow(/partial provenance/);
  });

  it.each(["live", "backfill"] as const)("binds borrowed peak confidence for a %s fragment", (source) => {
    const open = event({ id: 57, startedAt: CLOCK_SEC - DAY_SEC, endedAt: null, recoveryPrice: null, source,
      peakDeviationBps: -960, currentFragmentPeakBps: -437 });
    const low = build([{ ...open, peakConfidenceTier: "low" }]);
    expect(low.legacyInclusive.result.lowConfidenceEventCount).toBe(1);
    expect(low.verifiedOnlyDiagnostic.result.lowConfidenceEventCount).toBe(source === "live" ? 1 : 0);
    expect(low.eventSetSha256).not.toBe(build([open]).eventSetSha256);
  });

  it("rejects summary tampering and raw-event attachment", () => {
    const summary = build(USDG_LEGACY_EVENTS);

    expect(() => SafetyScoreV9PegProvenanceSummarySchema.parse({
      ...summary,
      legacyInclusive: {
        ...summary.legacyInclusive,
        result: { ...summary.legacyInclusive.result, pegScore: 85 },
      },
    })).toThrow(/summary digest does not match|score projections do not reconcile/);
    expect(() => SafetyScoreV9PegProvenanceSummarySchema.parse({
      ...summary,
      rawEvents: USDG_LEGACY_EVENTS,
    })).toThrow();
    expect(() => captureSafetyScoreV9PegProvenanceById(
      {
        clockSec: CLOCK_SEC,
        pegDataById: { [ASSET_ID]: pegSummary(USDG_LEGACY_EVENTS) },
      },
      {
        clockSec: CLOCK_SEC + 1,
        eventsByCoin: new Map([[ASSET_ID, USDG_LEGACY_EVENTS]]),
      },
    )).toThrow(/source clock does not match/);
  });

  it("fails closed when the recomputed legacy-inclusive summary differs", () => {
    const events = [event({
      id: 31,
      startedAt: CLOCK_SEC - 10 * DAY_SEC,
      peakDeviationBps: -400,
    })];
    const expected = expectedFor(events);

    expect(() => build(events, {
      expected: { ...expected, pegPct: expected.pegPct! - 0.01 },
    })).toThrow(/Legacy-inclusive peg summary mismatch.*pegPct/);
  });

  it.each([
    {
      label: "mixed assets",
      mutate: (base: DepegEvent) => ({ ...base, stablecoinId: "other-asset" }),
      error: /Mixed asset event/,
    },
    {
      label: "future event",
      mutate: (base: DepegEvent) => ({
        ...base,
        startedAt: CLOCK_SEC + 1,
        endedAt: CLOCK_SEC + 3_601,
      }),
      error: /later than the scoring clock/,
    },
    {
      label: "partial provenance",
      mutate: (base: DepegEvent) => ({
        ...base,
        provenance: { confidenceTier: "high" },
      }),
      error: /partial provenance/,
    },
    {
      label: "cross-source replay provenance",
      mutate: (base: DepegEvent) => ({
        ...base,
        source: "live" as const,
        provenance: replayProvenance("high"),
      }),
      error: /replay provenance for a non-replay source/,
    },
    {
      label: "contradictory audit eligibility",
      mutate: (base: DepegEvent) => ({
        ...base,
        provenance: {
          ...auditProvenance("false_positive", "medium"),
          pegScoreEligible: true,
        },
      }),
      error: /contradictory peg-score eligibility/,
    },
    {
      label: "future provenance",
      mutate: (base: DepegEvent) => ({
        ...base,
        provenance: {
          ...auditProvenance("confirmed", "high"),
          updatedAt: CLOCK_SEC + 1,
        },
      }),
      error: /future-dated provenance/,
    },
  ])("rejects $label", ({ mutate, error }) => {
    const malformed = mutate(event({
      id: 41,
      startedAt: CLOCK_SEC - 10 * DAY_SEC,
      peakDeviationBps: -400,
    }));

    expect(() => build([malformed])).toThrow(error);
  });

  it("rejects duplicate event identities", () => {
    const duplicate = event({
      id: 51,
      startedAt: CLOCK_SEC - 10 * DAY_SEC,
      peakDeviationBps: -400,
    });

    expect(() => build([duplicate, { ...duplicate }])).toThrow(/Duplicate event ID 51/);
  });
});

const DIGEST = "a".repeat(64);

// Match the production peg-analytics query's newest-first accumulation order.
const publicationEvents = () => legacyEvents().sort((left, right) => right.startedAt - left.startedAt);

const identityPegSummary = (events: readonly DepegEvent[], clockSec: number) =>
  buildPegSummary(events, clockSec, TRACKING_START_SEC, "peg-score:identity-fixture-v1");

function selected<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const value = record[ASSET_ID];
  return value === undefined ? {} : { [ASSET_ID]: value };
}

function selectedTemplate() {
  const full = createSafetyScoreV9FullRegistryInput();
  return createReportCardsFixedInput({
    captureKind: "exact-publication-inputs",
    activeAssetIds: [ASSET_ID],
    capturedAt: full.capturedAt,
    sourceGeneration: full.sourceGeneration,
    dexGenerationId: full.dexGenerationId,
    redemptionGenerationId: full.redemptionGenerationId,
    registryRevision: full.registryRevision,
    methodologyVersion: full.methodologyVersion,
    clockSec: full.clockSec,
    updatedAt: full.updatedAt,
    liquidityStale: full.liquidityStale,
    redemptionStale: full.redemptionStale,
    inputFreshness: full.inputFreshness,
    pegDataById: {},
    activeDepegPeakBpsById: {},
    dexLiqMap: selected(full.dexLiqMap),
    redemptionBackstopMap: selected(full.redemptionBackstopMap),
    bluechipMap: selected(full.bluechipMap),
    resolvedBlacklistStatuses: selected(full.resolvedBlacklistStatuses),
    liveReserveMap: selected(full.liveReserveMap),
    liveReserveProvenanceMap: selected(full.liveReserveProvenanceMap),
    chainCirculatingById: selected(full.chainCirculatingById),
    aggregateCirculatingById: selected(full.aggregateCirculatingById),
    dexDeploymentSupplyCoverageById: selected(
      full.dexDeploymentSupplyCoverageById,
    ),
    collateralDriftCoins: [],
    liveToFallbackCoins: [],
  });
}

const SINGLE_ASSET_TEMPLATE = selectedTemplate();

function singleAssetFixedInput(events: readonly DepegEvent[]) {
  const { baseInputGenerationId: _baseInputGenerationId, ...draft } = structuredClone(SINGLE_ASSET_TEMPLATE);
  return createReportCardsFixedInput({
    ...draft,
    pegDataById: { [ASSET_ID]: identityPegSummary(events, draft.clockSec) },
  });
}

function summary(
  events: readonly DepegEvent[],
  fixedInput: ReturnType<typeof singleAssetFixedInput>,
) {
  return buildSafetyScoreV9PegProvenanceSummary({
    assetId: ASSET_ID,
    events,
    trackingStartSec: TRACKING_START_SEC,
    clockSec: fixedInput.clockSec,
    expectedLegacyInclusive: projectSafetyScoreV9PegScoreResult(
      computePegScore([...events], TRACKING_START_SEC, fixedInput.clockSec),
    ),
  });
}

function withOneVerifiedReplay(
  events: readonly DepegEvent[],
  clockSec: number,
): DepegEvent[] {
  return events.map((event, index) =>
    index === 0
      ? {
          ...event,
          provenance: {
            ...identityReplayProvenance(clockSec, "high"),
            replayRunId: "replay:identity-fixture",
            updatedAt: clockSec - 1,
          },
        }
      : event,
  );
}

describe("diagnostic V9 peg provenance identity boundary", () => {
  it.each(["protocol-par", "protocol-redeem"])(
    "rejects nominal replay provenance without reclassifying legacy redemption: %s",
    (source) => {
      const events = publicationEvents();
      const fixedInput = singleAssetFixedInput(events);
      const verified = withOneVerifiedReplay(events, fixedInput.clockSec);
      verified[0]!.provenance!.sourcePriceProviders = [source];
      if (source === "protocol-par") {
        expect(() => summary(verified, fixedInput)).toThrow("non-observed price provenance");
      } else {
        expect(summary(verified, fixedInput).classes["provenance-high"].eventCount).toBe(1);
      }
    },
  );
  it("round-trips a compact publication-exact provenance seed and rejects tampering", () => {
    const events = publicationEvents();
    const fixedInput = singleAssetFixedInput(events);
    const pegProvenanceById = {
      [ASSET_ID]: summary(events, fixedInput),
    };
    const safetyScoreIdentity = {
      model: "v9-input" as const,
      schemaVersion: 1 as const,
      methodologyVersion: fixedInput.methodologyVersion,
      evaluationBuildDigest: DIGEST,
      baseInputGenerationId: fixedInput.baseInputGenerationId,
      publicationGenerationId: fixedInput.sourceGeneration,
    };
    const entry =
      buildSafetyScoreV9PegProvenanceSeedCacheEntry({
        sourceGeneration: fixedInput.sourceGeneration,
        clockSec: fixedInput.clockSec,
        safetyScoreIdentity,
        pegProvenanceById,
      });

    expect(entry.key).toBe(
      "report-cards:v9-peg-provenance-seed:exact",
    );
    expect(
      parseSafetyScoreV9PegProvenanceSeed(entry.value),
    ).toMatchObject({
      sourceGeneration: fixedInput.sourceGeneration,
      clockSec: fixedInput.clockSec,
      safetyScoreIdentity,
      pegProvenanceById,
    });

    const tampered = JSON.parse(entry.value);
    tampered.clockSec += 1;
    expect(() =>
      parseSafetyScoreV9PegProvenanceSeed(
        JSON.stringify(tampered),
      ),
    ).toThrow(/seed digest|summary clock/);
  });

  it("changes USDG diagnostics without changing score or candidate bytes", async () => {
    const events = publicationEvents();
    const base = singleAssetFixedInput(events);
    const legacySummary = summary(events, base);
    const verifiedEvents = withOneVerifiedReplay(events, base.clockSec);
    const verifiedSummary = summary(verifiedEvents, base);
    const legacyDiagnostic = normalizeFixedInput({
      ...base,
      pegProvenanceById: { [ASSET_ID]: legacySummary },
    });
    const verifiedDiagnostic = normalizeFixedInput({
      ...base,
      pegProvenanceById: { [ASSET_ID]: verifiedSummary },
    });

    expect(legacySummary.legacyInclusive.result.pegScore).toBe(97);
    expect(verifiedSummary.legacyInclusive.result).toEqual(
      legacySummary.legacyInclusive.result,
    );
    expect(legacySummary.classes["legacy-backfill-unprovenanced"].eventCount).toBe(13);
    expect(verifiedSummary.classes["legacy-backfill-unprovenanced"].eventCount).toBe(12);
    expect(verifiedSummary.classes["provenance-high"].eventCount).toBe(1);
    expect(verifiedSummary.contentSha256).not.toBe(legacySummary.contentSha256);
    expect(legacyDiagnostic.baseInputGenerationId).toBe(base.baseInputGenerationId);
    expect(verifiedDiagnostic.baseInputGenerationId).toBe(base.baseInputGenerationId);

    const publishedAtSec = base.clockSec + 1;
    const pipelines = [base, legacyDiagnostic, verifiedDiagnostic].map(
      (fixedInput) =>
        buildSafetyScoreV9Candidate({
          fixedInput,
          extension: buildSafetyScoreV9BaselineExtension(fixedInput),
          publishedAtSec,
        }),
    );
    const [basePipeline, legacyPipeline, verifiedPipeline] = pipelines;
    expect(legacyPipeline.compiledFacts.v9FactSetDigest).toBe(
      basePipeline.compiledFacts.v9FactSetDigest,
    );
    expect(verifiedPipeline.evaluatedSet.scoreResultDigest).toBe(
      basePipeline.evaluatedSet.scoreResultDigest,
    );
    expect(legacyPipeline.candidate.factSetDigest).toBe(
      basePipeline.candidate.factSetDigest,
    );
    expect(verifiedPipeline.candidate.resultDigest).toBe(
      basePipeline.candidate.resultDigest,
    );
    expect(stableJsonStringifyV1(legacyPipeline.candidate)).toBe(
      stableJsonStringifyV1(basePipeline.candidate),
    );
    expect(stableJsonStringifyV1(verifiedPipeline.candidate)).toBe(
      stableJsonStringifyV1(basePipeline.candidate),
    );

    const identity = {
      model: "v8" as const,
      schemaVersion: 1 as const,
      methodologyVersion: base.methodologyVersion,
      evaluationBuildDigest: DIGEST,
      baseInputGenerationId: base.baseInputGenerationId,
      publicationGenerationId: base.sourceGeneration,
    };
    const [baseV8, legacyV8, verifiedV8] =
      await Promise.all([
        buildReportCardsFixedInputCacheEntry(base, identity),
        buildReportCardsFixedInputCacheEntry(legacyDiagnostic, identity),
        buildReportCardsFixedInputCacheEntry(verifiedDiagnostic, identity),
      ]);
    expect(legacyV8.value).toBe(baseV8.value);
    expect(verifiedV8.value).toBe(baseV8.value);
  });

  it("rejects raw events and tampered summaries at normalization", () => {
    const events = publicationEvents();
    const base = singleAssetFixedInput(events);
    const diagnostic = summary(events, base);

    expect(() =>
      normalizeFixedInput({
        ...base,
        pegProvenanceById: {
          [ASSET_ID]: { ...diagnostic, rawEvents: events },
        },
      }),
    ).toThrow();
    expect(() =>
      normalizeFixedInput({
        ...base,
        pegProvenanceById: {
          [ASSET_ID]: {
            ...diagnostic,
            legacyInclusive: {
              ...diagnostic.legacyInclusive,
              result: {
                ...diagnostic.legacyInclusive.result,
                pegScore: 85,
              },
            },
          },
        },
      }),
    ).toThrow(/summary digest does not match|score does not match/);
  });
});

const DIRECTIONAL_ASSET_ID = "alpha";
const DIRECTIONAL_CLOCK_SEC = makeV9FixedInput().clockSec;
const THREE_DAYS = 3 * 86_400;
const PREMIUM_WEIGHT = V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegPremiumWeight;
const DIRECTIONAL_PEG_SCORE = 81;
const SUMMARY_PEG_SCORE = 49;

type DirectionalPeg = NonNullable<ReturnType<typeof makeV9FixedInput>["safetyScoreV9DirectionalPeg"]>;

function directionalPeg(overrides: Partial<DirectionalPeg> = {}): DirectionalPeg {
  return {
    premiumWeight: PREMIUM_WEIGHT,
    pegScoreById: { [DIRECTIONAL_ASSET_ID]: DIRECTIONAL_PEG_SCORE },
    // Keyed by exactly the witness ids: null is an observed premium-only open event.
    activeDiscountPeakBpsById: { [DIRECTIONAL_ASSET_ID]: null },
    ...overrides,
  };
}

/** An open event at `peakBps`, with the summary (and cap witness) reporting it open. */
function openEventInput(
  peakBps: number,
  options: { directionalPeg: DirectionalPeg | null; pegScore?: number | null },
) {
  return makeV9FixedInput({
    clockSec: DIRECTIONAL_CLOCK_SEC,
    activeDepeg: true,
    activeDepegPeakBps: Math.abs(peakBps),
    currentDeviationBps: peakBps,
    eventCount: 1,
    worstDeviationBps: peakBps,
    lastEventAt: DIRECTIONAL_CLOCK_SEC - THREE_DAYS,
    pegScore: options.pegScore === undefined ? SUMMARY_PEG_SCORE : options.pegScore,
    ...(options.directionalPeg === null ? {} : { safetyScoreV9DirectionalPeg: options.directionalPeg }),
  });
}

function compileAndEvaluate(fixed: ReturnType<typeof openEventInput>) {
  const extension = makeV9Extension({ registryFingerprint: fixed.registryFingerprint, clockSec: fixed.clockSec });
  const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixed, extension);
  return {
    facts: compiled.assets[0]!,
    evaluated: evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets[0]!,
  };
}

describe("Safety Score V9 directional peg fact", () => {
  it("absorbs an open premium: no active depeg, no cap, premium-weighted score", () => {
    const fixed = openEventInput(1_619, { directionalPeg: directionalPeg() });
    const peg = buildPeg(factBuilderContext(fixed));

    expect(peg).toMatchObject({
      status: { observationState: "known" },
      pegScore: deriveSafetyScoreV9PegScore(
        { pegScore: DIRECTIONAL_PEG_SCORE, activeDepeg: true, lastEventAt: DIRECTIONAL_CLOCK_SEC - THREE_DAYS },
        DIRECTIONAL_CLOCK_SEC,
      ),
      activeDepeg: false,
      activeDepegBps: null,
    });
    // The summary score and the any-direction peak are not what the fact publishes.
    expect(peg.pegScore).toBe(DIRECTIONAL_PEG_SCORE);
    expect(peg.pegScore).not.toBe(SUMMARY_PEG_SCORE);

    const { evaluated } = compileAndEvaluate(fixed);
    expect(evaluated.trace.caps.map((cap) => cap.source)).not.toContain("active-depeg");
    expect(evaluated.scoreInput.peg.activeDepegBps).toBeNull();
  });

  it("caps a premium-only capture in legacy mode, as today", () => {
    const fixed = openEventInput(1_619, { directionalPeg: null });
    const peg = buildPeg(factBuilderContext(fixed));

    expect(peg).toMatchObject({
      pegScore: SUMMARY_PEG_SCORE,
      activeDepeg: true,
      activeDepegBps: 1_619,
    });

    const { evaluated } = compileAndEvaluate(fixed);
    expect(evaluated.trace.caps).toContainEqual(
      expect.objectContaining({ source: "active-depeg", kind: "active-depeg:d", limit: 49 }),
    );
  });

  it("caps an open discount in both modes", () => {
    const legacy = openEventInput(-1_200, { directionalPeg: null });
    expect(buildPeg(factBuilderContext(legacy))).toMatchObject({
      activeDepeg: true,
      activeDepegBps: 1_200,
    });
    const legacyCaps = compileAndEvaluate(legacy).evaluated.trace.caps;
    expect(legacyCaps).toContainEqual(
      expect.objectContaining({ source: "active-depeg", kind: "active-depeg:d", limit: 49 }),
    );

    const directional = openEventInput(-1_200, {
      directionalPeg: directionalPeg({ activeDiscountPeakBpsById: { [DIRECTIONAL_ASSET_ID]: 1_200 } }),
    });
    expect(buildPeg(factBuilderContext(directional))).toMatchObject({
      status: { observationState: "known" },
      pegScore: DIRECTIONAL_PEG_SCORE,
      activeDepeg: true,
      activeDepegBps: 1_200,
    });
    const directionalCaps = compileAndEvaluate(directional).evaluated.trace.caps;
    expect(directionalCaps).toContainEqual(
      expect.objectContaining({ source: "active-depeg", kind: "active-depeg:d", limit: 49 }),
    );
  });

  it("enforces the severe discount cap before seven observed days", () => {
    const fixed = openEventInput(-4_556, {
      pegScore: null,
      directionalPeg: directionalPeg({
        pegScoreById: { [DIRECTIONAL_ASSET_ID]: null },
        activeDiscountPeakBpsById: { [DIRECTIONAL_ASSET_ID]: 4_556 },
      }),
    });
    const { facts, evaluated } = compileAndEvaluate(fixed);
    expect(facts.peg).toMatchObject({ pegScore: null, activeDepeg: true, activeDepegBps: 4_556 });
    expect(evaluated.trace.caps).toContainEqual(expect.objectContaining({ source: "active-depeg", limit: 25 }));
  });

  it("fails closed when a witness peak has no discount entry", () => {
    const context = factBuilderContext(openEventInput(1_619, { directionalPeg: directionalPeg() }));
    // Producer inconsistency the contract would reject; the builder must not read
    // an absent entry as "no discount" (R1/R2).
    delete (context.fixedInput.safetyScoreV9DirectionalPeg as DirectionalPeg).activeDiscountPeakBpsById[DIRECTIONAL_ASSET_ID];

    const peg = buildPeg(context);
    expect(peg.status.observationState).not.toBe("known");
    expect(peg.pegScore).toBeNull();
    expect(peg.activeDepeg).toBeNull();
    expect(peg.activeDepegBps).toBeNull();
    expect([...context.gaps.values()]).toContainEqual(
      expect.objectContaining({ reasonCode: "missing-peg-input" }),
    );
  });

  it("fails closed when the summary reports an open event with no witness peak", () => {
    const fixed = makeV9FixedInput({
      clockSec: DIRECTIONAL_CLOCK_SEC,
      activeDepeg: true,
      currentDeviationBps: -1_200,
      eventCount: 1,
      worstDeviationBps: -1_200,
      lastEventAt: DIRECTIONAL_CLOCK_SEC - THREE_DAYS,
      pegScore: SUMMARY_PEG_SCORE,
      safetyScoreV9DirectionalPeg: directionalPeg({ activeDiscountPeakBpsById: {} }),
    });
    const context = factBuilderContext(fixed);

    const peg = buildPeg(context);
    expect(peg.status.observationState).not.toBe("known");
    expect(peg.pegScore).toBeNull();
    expect(peg.activeDepeg).toBeNull();
    expect(peg.activeDepegBps).toBeNull();
    expect([...context.gaps.values()]).toContainEqual(
      expect.objectContaining({ reasonCode: "missing-peg-input" }),
    );
  });

  it("publishes partial active-depeg evidence for a discount the summary does not witness", () => {
    const context = factBuilderContext(makeV9FixedInput({
      clockSec: DIRECTIONAL_CLOCK_SEC,
      pegScore: SUMMARY_PEG_SCORE,
      safetyScoreV9DirectionalPeg: directionalPeg({ activeDiscountPeakBpsById: {} }),
    }));
    // Producer inconsistency the contract would reject: the summary reports no
    // open event, yet the directional input carries an open discount.
    (context.fixedInput.safetyScoreV9DirectionalPeg as DirectionalPeg)
      .activeDiscountPeakBpsById[DIRECTIONAL_ASSET_ID] = 1_200;

    const peg = buildPeg(context);
    expect(peg.status.observationState).not.toBe("known");
    expect(peg).toMatchObject({
      pegScore: DIRECTIONAL_PEG_SCORE,
      activeDepeg: true,
      activeDepegBps: 1_200,
    });
    expect([...context.gaps.values()]).toContainEqual(
      expect.objectContaining({ reasonCode: "missing-peg-input" }),
    );
  });

  it("fails closed when a directional capture omits its own score row", () => {
    const context = factBuilderContext(openEventInput(-1_200, {
      directionalPeg: directionalPeg({ activeDiscountPeakBpsById: { [DIRECTIONAL_ASSET_ID]: 1_200 } }),
    }));
    // Producer inconsistency the contract would reject; the builder must not
    // fall back to the summary's unweighted score either (defence in depth).
    delete (context.fixedInput.safetyScoreV9DirectionalPeg as DirectionalPeg).pegScoreById[DIRECTIONAL_ASSET_ID];

    const peg = buildPeg(context);
    expect(peg.status.observationState).not.toBe("known");
    expect(peg.pegScore).toBeNull();
    expect([...context.gaps.values()]).toContainEqual(
      expect.objectContaining({ reasonCode: "missing-peg-input" }),
    );
  });

  it("fails closed when the captured premium weight is not the policy weight", () => {
    const fixed = openEventInput(1_619, { directionalPeg: directionalPeg({ premiumWeight: 0.5 }) });
    const extension = makeV9Extension({ registryFingerprint: fixed.registryFingerprint, clockSec: fixed.clockSec });
    expect(() => compileSafetyScoreV9FactSetFromFixedInput(fixed, extension)).toThrow(
      `Directional peg input premium weight 0.5 does not match policy pegPremiumWeight ${PREMIUM_WEIGHT}`,
    );
  });
});

const ctxFor = (opts?: Parameters<typeof makeV9FixedInput>[0]) => factBuilderContext(makeV9FixedInput(opts));
const gapCodes = (c: ReturnType<typeof factBuilderContext>) => [...c.gaps.values()];

describe("direct peg fact builder", () => {
  it.each([{ ageSec: 500, state: "known" }, { ageSec: 501, state: "stale" }])("retains observed magnitude and applies the freshness boundary at age $ageSec", ({ ageSec, state }) => {
    const clockSec = makeV9FixedInput().clockSec;
    const c = ctxFor({ clockSec, currentDeviationBps: -123, pegObservedAtSec: clockSec - ageSec, lastEventAt: clockSec - 1, pegScore: 88 });
    const res = buildPeg(c);
    expect(res).toMatchObject({ status: { observationState: state }, referenceKind: "fiat", referenceKey: "USD", currentDeviationBps: 123, pegScore: 88, activeDepeg: false, activeDepegBps: null });
    expect(c.evidence.get(res.status.evidenceRefIds[0]!)).toMatchObject({
      observedAtSec: clockSec - ageSec, sourceGenerationId: c.extension.sources.peg.generationId,
      freshness: { state: state === "known" ? "current" : "stale", ageSec, maxAgeSec: 500 },
    });
  });

  it.each([true, undefined])("does not hide an explicit current-price failure behind a quiet history: %s", (currentPriceUnavailable) => {
    const { baseInputGenerationId: _base, ...draft } = makeV9FixedInput({ currentDeviationBps: null, eventCount: 0, worstDeviationBps: null, lastEventAt: null, activeDepeg: false });
    const id = draft.activeAssetIds[0]!;
    const c = factBuilderContext(createReportCardsFixedInput({ ...draft, pegDataById: { ...draft.pegDataById, [id]: { ...draft.pegDataById[id]!, currentPriceUnavailable } } }));
    const peg = buildPeg(c);
    expect(peg.status.observationState).toBe(currentPriceUnavailable ? "bounded-unknown" : "known");
    expect(peg.currentDeviationBps).toBe(currentPriceUnavailable ? null : 0);
    if (currentPriceUnavailable) expect(gapCodes(c)).toContainEqual(expect.objectContaining({ causeProof: expect.objectContaining({ cause: "A", producerState: "producer-failed", rejectionCode: "peg-current-price-unavailable" }) }));
    else expect(c.gaps.size).toBe(0);
  });

  it("does not replace an absent peg observation with neutral peg values", () => {
    const c = ctxFor({ omitPegRow: true });
    expect(buildPeg(c)).toMatchObject({ status: { observationState: "missing" }, pegScore: null, currentDeviationBps: null, activeDepeg: null, activeDepegBps: null });
    expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-peg-input" }));
  });

  it.each([[undefined, "known"], [null, "missing"], [-78_622, "stale"]] as const)("uses the summary clock only when the quote clock is absent (%s)", (quoteOffset, state) => {
    const fixed = makeV9FixedInput({ clockSec: 1_800_000_000, currentDeviationBps: -123, pegScore: 88 });
    const c = factBuilderContext(fixed);
    const row = c.fixedInput.pegDataById[c.asset.assetId]!;
    row.priceSource = "coingecko";
    if (quoteOffset === undefined) delete row.priceObservedAt;
    else row.priceObservedAt = quoteOffset === null ? null : fixed.clockSec + quoteOffset;
    c.extension.sources.peg.observedAtSec = fixed.clockSec - 300;
    const res = buildPeg(c);
    expect(res.status.observationState).toBe(state);
    expect(res.currentDeviationBps).toBe(quoteOffset === null ? null : 123);
    if (state === "known") expect(c.evidence.get(res.status.evidenceRefIds[0]!)?.observedAtSec).toBe(fixed.clockSec - 300);
    else expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-peg-input" }));
  });

  it.each([[undefined, 97], [null, 88], [-1, 97], [0, 88], [1, 88]] as const)("uses the captured endpoint or the legacy event start at the quiet-history cutoff (%s)", (offset, expected) => {
    const c = ctxFor({ pegScore: 88 });
    const cutoff = c.fixedInput.clockSec - 94_672_800;
    c.fixedInput.pegDataById[c.asset.assetId]!.lastEventAt = cutoff - 239 * 86_400;
    if (offset !== undefined) c.fixedInput.pegEvidenceById = { [c.asset.assetId]: { lastAffectedAtSec: offset === null ? null : cutoff + offset } };
    expect(buildPeg(c).pegScore).toBe(expected);
  });

  it.each(["history-only", "empty", "held"] as const)("handles a scheduled summary with a %s evidence map", (gen) => {
    const c = ctxFor({ clockSec: 1_800_000_000, currentDeviationBps: -300, pegScore: 91 });
    const id = c.asset.assetId;
    const row = c.fixedInput.pegDataById[id]!;
    row.pegCurrency = "EUR";
    row.lastEventAt = c.fixedInput.clockSec - 1;
    const history = { lastAffectedAtSec: c.fixedInput.clockSec - 1 };
    c.fixedInput.pegEvidenceById = gen === "empty" ? {} : {
      [id]: gen === "history-only" ? history : { ...history, referenceAdmission: {
        status: "held-closed-session", reason: "reference-market-closed", kind: "fx", source: "openExchangeRates", cadence: "intraday",
        referenceObservedAtSec: c.fixedInput.clockSec - 3600, quoteObservedAtSec: row.priceObservedAt!, decisionAtSec: c.fixedInput.clockSec, budgetSec: 21_600, sessionOpenedAtSec: null, generation: "fixture-fx", policyVersion: 1,
      } },
    };
    expect(getPegReferenceEvidence(c.fixedInput, id)).toEqual(gen === "history-only" ? undefined : gen === "empty" ? {} : c.fixedInput.pegEvidenceById[id]);
    expect(buildPeg(c)).toMatchObject({ status: { observationState: gen === "history-only" ? "known" : "bounded-unknown" }, currentDeviationBps: gen === "history-only" ? 300 : null, pegScore: 91 });
  });

  it.each([[21, "known", 100], [22, "bounded-unknown", null]] as const)("revalidates a fresh EUR admission across the Friday close (capture hour %s)", (hour, state, deviation) => {
    const obs = Date.UTC(2026, 10, 13, 21, 59) / 1000;
    const clockSec = Date.UTC(2026, 10, 13, hour, hour === 21 ? 59 : 1) / 1000;
    const c = ctxFor({ clockSec, currentDeviationBps: -500, pegObservedAtSec: obs });
    const id = c.asset.assetId;
    Object.assign(c.fixedInput.pegDataById[id]!, { pegCurrency: "EUR", pegReference: { source: "fx", valueUsd: 1.2, asOf: obs, contributorCount: 1 } });
    c.fixedInput.pegEvidenceById = { [id]: { admittedDeviationBps: 100, referenceAdmission: {
      status: "admitted", reason: "live-reference", kind: "fx", source: "openExchangeRates", cadence: "intraday",
      referenceObservedAtSec: obs - 60, quoteObservedAtSec: obs, decisionAtSec: obs, budgetSec: 21_600, sessionOpenedAtSec: null, generation: "friday-fx", policyVersion: 1,
    } } };
    expect(buildPeg(c)).toMatchObject({ status: { observationState: state }, currentDeviationBps: deviation });
  });

  it("withholds the quiet floor when a newer blind incident follows the older proven endpoint", () => {
    const clockSec = 1_795_000_000;
    const c = ctxFor({ clockSec, pegScore: 54, lastEventAt: 1_791_009_048 });
    c.fixedInput.pegEvidenceById = { [c.asset.assetId]: { lastAffectedAtSec: clockSec - 1_200 * 86_400, lastUncertainAffectedAtSec: 1_791_295_299 } };
    expect(buildPeg(c).pegScore).toBe(54);
  });

  it.each([
    ["chainlink-nav", 4 * 86_400, "known", 4 * 86_400], ["chainlink-nav+coingecko", 14_743, "known", 4 * 86_400],
    ["chainlink-nav+coingecko", 4 * 86_400 + 1, "stale", 4 * 86_400], ["superstate-liquidity", 4 * 86_400, "known", 4 * 86_400],
    ["jpmorgan-nav", 5 * 86_400, "known", 5 * 86_400], ["chainlink-nav+coingecko-low-volume", 1_801, "stale", 1_800],
    ["coingecko-low-volume", 1_801, "stale", 1_800], ["chainlink-nav+unregistered-feed", 1_801, "stale", 1_800],
  ] as const)("applies issuer NAV-oracle peg freshness budget for %s at age %is", (src, ageSec, state, maxAgeSec) => {
    const c = ctxFor({ clockSec: 1_800_000_000, currentDeviationBps: 0, pegObservedAtSec: 1_800_000_000 - ageSec, pegScore: 100 });
    c.extension.sources.peg.maxAgeSec = 1_800;
    c.fixedInput.pegDataById[c.asset.assetId]!.priceSource = src;
    const res = buildPeg(c);
    expect(res.status.observationState).toBe(state);
    expect(c.evidence.get(res.status.evidenceRefIds[0]!)?.freshness).toMatchObject({ maxAgeSec, ageSec });
  });

  it("withholds measured peg values when their reference is unresolved", () => {
    const fixed = makeV9FixedInput({ currentDeviationBps: -200, lastEventAt: makeV9FixedInput().clockSec - 1 });
    const ext = makeV9Extension({ registryFingerprint: fixed.registryFingerprint });
    ext.assets[0]!.pegReference = { referenceKind: "other", referenceKey: "unresolved:peg-reference:missing-parent", failureDomains: [] };
    const c = factBuilderContext(fixed, ext);
    expect(buildPeg(c)).toMatchObject({ status: { observationState: "bounded-unknown" }, pegScore: null, currentDeviationBps: null });
    expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-applicable-peg" }));
  });
});

describe("direct supply fact builder", () => {
  it.each<{ buckets: Record<string, number>; expectedUsd: number | null; state: "missing" | "known" }>([
    { buckets: {}, expectedUsd: null, state: "missing" },
    { buckets: { peggedUSD: 0 }, expectedUsd: 0, state: "known" },
    { buckets: { peggedUSD: 80, peggedEUR: 20 }, expectedUsd: 100, state: "known" },
  ])("distinguishes aggregate absence, measured zero and USD bucket sums: $buckets", ({ buckets, expectedUsd, state }) => {
    const c = ctxFor({ chainSupplyByChain: {}, aggregateCirculating: buckets });
    const res = buildSupply(c);
    expect(res).toMatchObject({ circulatingUsd: expectedUsd, circulatingUnits: null, referencePriceUsd: null, chainDistribution: null, status: { observationState: state }, selectedBridgeRoutes: [], selectedRouteSupplyShare: null });
    if (expectedUsd === null) expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-pillar-evidence" }));
    else {
      expect(res.sourceKind).toBe("aggregate-circulating");
      expect(c.evidence.get(res.status.evidenceRefIds[0]!)).toMatchObject({ sourceId: "report-cards-aggregate-circulating", disposition: "observed" });
    }
  });

  it.each([{ excessAgeSec: 0, state: "known" }, { excessAgeSec: 1, state: "stale" }])("uses the original aggregate observation clock at the carry-forward ceiling plus $excessAgeSec", ({ excessAgeSec, state }) => {
    const clockSec = SUPPLEMENTAL_RESTORE_MAX_AGE_SEC + makeV9FixedInput().clockSec;
    const observedAtSec = clockSec - SUPPLEMENTAL_RESTORE_MAX_AGE_SEC - excessAgeSec;
    const c = ctxFor({ clockSec, chainSupplyByChain: {}, aggregateCirculating: { peggedUSD: 123 }, supplyObservedAtSec: observedAtSec });
    const res = buildSupply(c);
    expect(res).toMatchObject({ circulatingUsd: 123, status: { observationState: state } });
    expect(c.evidence.get(res.status.evidenceRefIds[0]!)).toMatchObject({ observedAtSec, freshness: { maxAgeSec: SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } });
  });

  it("rejects a bridge partition that does not conserve the published aggregate", () => {
    const fixed = makeV9FixedInput({ chainSupplyByChain: {}, aggregateCirculating: { peggedUSD: 100 } });
    const ext = makeV9Extension({ registryFingerprint: fixed.registryFingerprint });
    ext.assets[0]!.supplyReview = {
      selectedBridgeRoutes: [{ deploymentRouteKey: "ethereum:fixture", supplyUsd: 99, supplyShare: 1, reviewState: "selected-reviewed", reviewedRouteKind: "controlled" }],
      selectedRouteSupplyShare: 1, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0, failureDomains: [],
    };
    expect(() => buildSupply(factBuilderContext(fixed, ext))).toThrow(/Aggregate bridge supply rows do not conserve/);
  });
});

const CHILD_ID = "apyusd-apyx";
const PARENT_ID = "apxusd-apyx";
const INHERITANCE_CLOCK_SEC = FULL_REGISTRY_CLOCK_SEC;

type FullInput = ReturnType<typeof createSafetyScoreV9FullRegistryInput>;
type TestMeta = V9ExtensionRegistryMeta & { pegReferenceId?: string };
type TestMetaOverrides = Partial<Pick<TestMeta, "variantOf" | "pegReferenceId">>;

function pick<T>(record: Readonly<Record<string, T>>, ids: readonly string[]): Record<string, T> {
  return Object.fromEntries(
    ids.flatMap((id) => (record[id] === undefined ? [] : [[id, record[id]!]])),
  );
}

function reseal(
  input: FullInput,
  overrides: Partial<Parameters<typeof createReportCardsFixedInput>[0]>,
) {
  const {
    schemaVersion: _schemaVersion,
    dexPayloadFingerprint: _dexPayloadFingerprint,
    redemptionPayloadFingerprint: _redemptionPayloadFingerprint,
    registryFingerprint: _registryFingerprint,
    inputMethodologyVersions: _inputMethodologyVersions,
    baseInputGenerationId: _baseInputGenerationId,
    ...draft
  } = input;
  return createReportCardsFixedInput({ ...draft, ...overrides });
}

function inheritanceTemplate() {
  const full = createSafetyScoreV9FullRegistryInput();
  const ids = [CHILD_ID, PARENT_ID] as const;
  return reseal(full, {
    activeAssetIds: [...ids],
    pegDataById: pick(full.pegDataById, ids),
    activeDepegPeakBpsById: pick(full.activeDepegPeakBpsById, ids),
    dexLiqMap: pick(full.dexLiqMap, ids),
    redemptionBackstopMap: pick(full.redemptionBackstopMap, ids),
    bluechipMap: pick(full.bluechipMap, ids),
    resolvedBlacklistStatuses: pick(full.resolvedBlacklistStatuses, ids),
    liveReserveMap: pick(full.liveReserveMap, ids),
    liveReserveProvenanceMap: pick(full.liveReserveProvenanceMap, ids),
    chainCirculatingById: pick(full.chainCirculatingById, ids),
    aggregateCirculatingById: pick(full.aggregateCirculatingById, ids),
    safetyScoreV9SupplyAttributionById: pick(full.safetyScoreV9SupplyAttributionById, ids),
    evidenceJournalById: pick(full.evidenceJournalById, ids),
    supplyAttributionJournalById: pick(full.supplyAttributionJournalById, ids),
    pegProvenanceById: pick(full.pegProvenanceById, ids),
    collateralDriftCoins: full.collateralDriftCoins.filter((coin) => ids.some((id) => id === coin.id)),
    liveToFallbackCoins: full.liveToFallbackCoins.filter((id) => ids.some((candidate) => candidate === id)),
  });
}

const TWO_ASSET_TEMPLATE = inheritanceTemplate();

function twoAssetInput(overrides: Partial<Parameters<typeof createReportCardsFixedInput>[0]> = {}) {
  return reseal(structuredClone(TWO_ASSET_TEMPLATE), overrides);
}

function metadata(overrides: Partial<Record<string, TestMetaOverrides>> = {}) {
  return new Map<string, V9ExtensionRegistryMeta>([
    [CHILD_ID, { ...ACTIVE_META_BY_ID.get(CHILD_ID)!, ...overrides[CHILD_ID] }],
    [PARENT_ID, { ...ACTIVE_META_BY_ID.get(PARENT_ID)!, ...overrides[PARENT_ID] }],
  ]);
}

function compiledChild(
  fixedInput: ReturnType<typeof twoAssetInput>,
  metaById: ReadonlyMap<string, V9ExtensionRegistryMeta> = metadata(),
) {
  return compileSafetyScoreV9FactSetFromFixedInput(
    fixedInput,
    buildSafetyScoreV9BaselineExtension(fixedInput, { metaById }),
  ).assets.find((asset) => asset.assetId === CHILD_ID)!;
}

function childPeg(
  fixedInput: ReturnType<typeof twoAssetInput>,
  metaById: ReadonlyMap<string, V9ExtensionRegistryMeta> = metadata(),
) {
  return compiledChild(fixedInput, metaById).peg;
}

function parentDepegPeg(fixedInput: ReturnType<typeof twoAssetInput>, peakBps: number) {
  const parent = fixedInput.pegDataById[PARENT_ID]!;
  return reseal(fixedInput, {
    pegDataById: {
      ...fixedInput.pegDataById,
      [PARENT_ID]: {
        ...parent,
        activeDepeg: true,
        currentDeviationBps: peakBps,
        eventCount: 1,
        lastEventAt: INHERITANCE_CLOCK_SEC - 100,
        worstDeviationBps: peakBps,
      },
    },
    activeDepegPeakBpsById: { [PARENT_ID]: Math.abs(peakBps) },
  });
}

/**
 * The v10.42 shape: the any-direction peak stays the summary's witness, while
 * the discount-only map decides whether the parent caps its children.
 */
function directionalParentDepegPeg(
  fixedInput: ReturnType<typeof twoAssetInput>,
  peakBps: number,
  discountPeakBps: number | null,
) {
  return reseal(parentDepegPeg(fixedInput, peakBps), {
    safetyScoreV9DirectionalPeg: {
      premiumWeight: V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegPremiumWeight,
      // A child inherits the parent's open-event state, not its score row, so
      // each captured row keeps its own summary score.
      pegScoreById: {
        [CHILD_ID]: fixedInput.pegDataById[CHILD_ID]!.pegScore,
        [PARENT_ID]: fixedInput.pegDataById[PARENT_ID]!.pegScore,
      },
      // Keyed by the parent's witness id; null records a premium-only open event.
      activeDiscountPeakBpsById: { [PARENT_ID]: discountPeakBps },
    },
  });
}

function compileParent(fixed: ReturnType<typeof createReportCardsFixedInput>) {
  const extension = buildSafetyScoreV9BaselineExtension(fixed, { metaById: metadata() });
  return compileSafetyScoreV9FactSetFromFixedInput(fixed, extension).assets.find((asset) => asset.assetId === PARENT_ID)!;
}

describe("Safety Score V9 peg-reference inheritance", () => {
  it.each([
    { priceSource: "protocol-par" },
    { priceSource: "pyth", priceObservedAtMode: "nominal_reference" as const },
  ])("withholds a nominal current peg fact despite a scored summary: %j", (provenance) => {
    const template = parentDepegPeg(twoAssetInput(), 700);
    const fixed = reseal(template, {
      pegDataById: {
        ...template.pegDataById,
        [PARENT_ID]: { ...template.pegDataById[PARENT_ID]!, ...provenance },
      },
    });
    const parent = compileParent(fixed).peg;
    expect(parent.pegScore).toBeNull();
    expect(parent.currentDeviationBps).toBeNull();
    expect(parent.activeDepegBps).toBeNull();
  });

  it.each([
    { priceSource: "protocol-par", priceObservedAtMode: "nominal_reference" as const,
      producerState: "unsupported-reader", rejectionCode: "peg-nominal-reference-only" },
    { priceSource: "missing", currentPriceUnavailable: true,
      producerState: "producer-failed", rejectionCode: "peg-current-price-unavailable" },
  ])("binds a captured unusable current peg to A without admitting parity: $rejectionCode", (testCase) => {
    const { producerState, rejectionCode, ...provenance } = testCase;
    const template = twoAssetInput();
    const fixed = reseal(template, {
      pegDataById: {
        ...template.pegDataById,
        [PARENT_ID]: { ...template.pegDataById[PARENT_ID]!, ...provenance,
          currentDeviationBps: null, eventCount: 2, worstDeviationBps: -189 },
      },
    });
    const parent = compileParent(fixed);
    const gap = parent.gaps.find((entry) => entry.gapId === `${PARENT_ID}:gap:peg`)!;
    expect(gap.causeProof).toMatchObject({ cause: "A", producerState, rejectionCode });
    expect(parent.evidence.find((entry) => entry.evidenceId === gap.causeProof.evidenceRefIds[0]))
      .toMatchObject({ disposition: "rejected", causeBinding: { assetId: PARENT_ID,
        scope: { componentKey: "peg", requiredDatum: "peg" }, producerState, rejectionCode } });
    expect(parent.peg.currentDeviationBps).toBeNull();
    expect(parent.peg.pegScore).toBeNull();
    expect(fixed.pegDataById[PARENT_ID]!.worstDeviationBps).toBe(-189);
  });

  it.each([true, undefined])("keeps explicit current-price failure separate from quiet zero-event history: %s", (currentPriceUnavailable) => {
    const template = twoAssetInput();
    const fixed = reseal(template, { pegDataById: {
      ...template.pegDataById,
      [PARENT_ID]: { ...template.pegDataById[PARENT_ID]!, priceSource: "coingecko",
        currentPriceUnavailable, currentDeviationBps: null, activeDepeg: false,
        eventCount: 0, lastEventAt: null, worstDeviationBps: null },
    }, activeDepegPeakBpsById: {} });
    const parent = compileParent(fixed);
    if (currentPriceUnavailable) {
      expect(parent.peg.status.observationState).not.toBe("known");
      expect(parent.peg.currentDeviationBps).toBeNull();
      expect(parent.gaps.find((gap) => gap.gapId === `${PARENT_ID}:gap:peg`)?.causeProof)
        .toMatchObject({ cause: "A", producerState: "producer-failed", rejectionCode: "peg-current-price-unavailable" });
    } else {
      expect(parent.peg.status.observationState).toBe("known");
      expect(parent.peg.currentDeviationBps).toBe(0);
      expect(parent.gaps.some((gap) => gap.gapId === `${PARENT_ID}:gap:peg`)).toBe(false);
    }
  });

  it("binds stale observed peg evidence to its own producer budget", () => {
    const template = twoAssetInput();
    const fixed = reseal(template, {
      pegDataById: { ...template.pegDataById, [PARENT_ID]: {
        ...template.pegDataById[PARENT_ID]!, priceSource: "coingecko",
        priceObservedAtMode: "upstream", priceObservedAt: INHERITANCE_CLOCK_SEC - 86400,
      } },
    });
    const parent = compileParent(fixed);
    expect(parent.gaps.find((entry) => entry.gapId === `${PARENT_ID}:gap:peg`)!.causeProof)
      .toMatchObject({ cause: "A", producerState: "stale-producer", rejectionCode: "peg-observation-stale" });
    expect(parent.peg.status.observationState).toBe("stale");
    expect(parent.evidence.find((entry) => entry.evidenceId === `${PARENT_ID}:peg`)!.observedAtSec)
      .toBe(INHERITANCE_CLOCK_SEC - 86400);
  });

  it("does not invent a failed attempt for a wholly absent peg row", () => {
    const template = twoAssetInput();
    const pegDataById = { ...template.pegDataById };
    delete pegDataById[PARENT_ID];
    const fixed = reseal(template, { pegDataById });
    const parent = compileParent(fixed);
    expect(parent.gaps.find((entry) => entry.gapId === `${PARENT_ID}:gap:peg`)!.causeProof)
      .toMatchObject({ cause: "U", reason: "not-yet-researched" });
  });

  it.each([-2_500, 2_500])("passes apyUSD's tracked parent active-depeg peak into the child peg fact: %s bps", (peakBps) => {
    const fixed = parentDepegPeg(twoAssetInput(), peakBps);
    const extension = buildSafetyScoreV9BaselineExtension(fixed, { metaById: metadata() });
    const childExtension = extension.assets.find((asset) => asset.assetId === CHILD_ID)!;

    expect(buildPegReference(metadata().get(CHILD_ID)!, metadata())).toEqual(childExtension.pegReference);
    expect(childExtension.pegReference).toMatchObject({
      referenceKind: "nav",
      referenceKey: "nav:" + CHILD_ID + ":peg-reference:" + PARENT_ID,
    });
    const child = compiledChild(fixed);
    expect(child.peg).toMatchObject({
      pegScore: 100,
      activeDepeg: true,
      activeDepegBps: 2_500,
    });
  });

  it.each([
    {
      label: "premium",
      peakBps: 700,
      discountPeakBps: null,
      expected: { pegScore: null, activeDepeg: null, activeDepegBps: null },
      expectedApplicability: "not-applicable",
    },
    {
      label: "discount",
      peakBps: -2_500,
      discountPeakBps: 2_500,
      expected: { pegScore: 100, activeDepeg: true, activeDepegBps: 2_500 },
      expectedApplicability: "required",
    },
  ] as const)("inherits only a parent $label into a configured-reference child", (testCase) => {
    const fixed = directionalParentDepegPeg(twoAssetInput(), testCase.peakBps, testCase.discountPeakBps);
    const child = childPeg(fixed);

    expect(child).toMatchObject(testCase.expected);
    expect(child.status.applicability.state).toBe(testCase.expectedApplicability);
    expect(child.status.observationState).toBe("known");
  });

  it.each([[null, 1_200, CHILD_ID], [1_400, 1_200, PARENT_ID]])(
    "uses the worse discount from the child and parent (%s / %s)", (parentPeak, childPeak, sourceId) => {
      const template = directionalParentDepegPeg(twoAssetInput(), parentPeak === null ? 700 : -parentPeak, parentPeak);
      const fixed = reseal(template, {
        activeDepegPeakBpsById: { ...template.activeDepegPeakBpsById, [CHILD_ID]: childPeak },
        safetyScoreV9DirectionalPeg: {
          ...template.safetyScoreV9DirectionalPeg!,
          activeDiscountPeakBpsById: { [CHILD_ID]: childPeak, [PARENT_ID]: parentPeak },
        },
      });
      const child = compiledChild(fixed);
      expect(child.peg).toMatchObject({ activeDepeg: true, activeDepegBps: Math.max(childPeak, parentPeak ?? 0) });
      expect(child.peg.status.evidenceRefIds).toContain(`${CHILD_ID}:active-discount:${sourceId}`);
    },
  );

  it("leaves an asset without pegReferenceId on its own peg data", () => {
    const fixed = parentDepegPeg(twoAssetInput(), 700);
    const parent = compileParent(fixed).peg;

    expect(parent.referenceKind).toBe("fiat");
    expect(parent.activeDepegBps).toBe(700);
  });


  it.each([
    ["self-reference", CHILD_ID, { [CHILD_ID]: { variantOf: CHILD_ID, pegReferenceId: CHILD_ID } }],
    [
      "unresolvable reference",
      "missing-parent",
      { [CHILD_ID]: { variantOf: "missing-parent", pegReferenceId: "missing-parent" } },
    ],
    [
      "two-node cycle",
      PARENT_ID,
      {
        [CHILD_ID]: { pegReferenceId: PARENT_ID },
        [PARENT_ID]: { pegReferenceId: CHILD_ID },
      },
    ],
  ] as const)("fails closed for %s", (_label, _referenceId, overrides) => {
    const fixed = parentDepegPeg(twoAssetInput(), 2_500);
    const extension = buildSafetyScoreV9BaselineExtension(fixed, {
      metaById: metadata(overrides),
    });
    const childExtension = extension.assets.find((asset) => asset.assetId === CHILD_ID)!;
    const peg = childPeg(fixed, metadata(overrides));

    expect(childExtension.pegReference?.referenceKey).toMatch(/^unresolved:peg-reference:/);
    expect(peg.status.observationState).toBe("bounded-unknown");
    expect(peg.activeDepegBps).toBeNull();
  });

  it("quarantines a variantOf / pegReferenceId mismatch without discarding the valid parent", () => {
    const fixed = twoAssetInput();
    const extension = buildSafetyScoreV9BaselineExtension(fixed, {
      metaById: metadata({
        [CHILD_ID]: { variantOf: PARENT_ID, pegReferenceId: "different-parent" },
      }),
    });
    expect(extension.assets.find((asset) => asset.assetId === CHILD_ID)?.admissionQuarantine).toMatchObject({
      code: "fact-build-failed",
      message: expect.stringMatching(/peg reference data error.*variantOf.*pegReferenceId/),
    });
    const baseline = buildSafetyScoreV9BaselineExtension(fixed, { metaById: metadata() });
    expect(extension.assets.find((asset) => asset.assetId === PARENT_ID)).toEqual(
      baseline.assets.find((asset) => asset.assetId === PARENT_ID),
    );
  });
});

const CONTRACT_PREMIUM_WEIGHT = V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegPremiumWeight;
type DirectionalPegContract = NonNullable<ReportCardsFixedInput["safetyScoreV9DirectionalPeg"]>;
type Draft = Omit<ReportCardsFixedInput, "baseInputGenerationId">;

/** Re-derive the base generation so only the directional admission can reject. */
function draft(input: ReportCardsFixedInput): Draft {
  const { baseInputGenerationId: _baseInputGenerationId, ...rest } = input;
  return rest;
}

function directional(overrides: Partial<DirectionalPegContract> = {}): DirectionalPegContract {
  return {
    premiumWeight: CONTRACT_PREMIUM_WEIGHT,
    pegScoreById: { alpha: 99 },
    activeDiscountPeakBpsById: {},
    ...overrides,
  };
}

describe("Safety Score V9 directional peg fixed-input contract", () => {
  it("admits a capture that omits the optional directional peg input", () => {
    const normalized = normalizeFixedInput(draft(makeV9FixedInput()));
    expect(normalized.safetyScoreV9DirectionalPeg).toBeUndefined();
  });

  it("admits a well-formed directional ingress and sorts its records", () => {
    const input = draft(makeV9TwoAssetFixedInput());
    const normalized = normalizeFixedInput({
      ...input,
      // One row keeps its null score; the other keeps its captured non-null score.
      pegDataById: {
        alpha: { ...input.pegDataById.alpha!, pegScore: null },
        beta: input.pegDataById.beta!,
      },
      activeDepegPeakBpsById: { beta: 1_200, alpha: 1_619 },
      safetyScoreV9DirectionalPeg: directional({
        pegScoreById: { beta: 99, alpha: null },
        activeDiscountPeakBpsById: { beta: 1_200, alpha: null },
      }),
    });

    expect(normalized.safetyScoreV9DirectionalPeg).toEqual({
      premiumWeight: CONTRACT_PREMIUM_WEIGHT,
      pegScoreById: { alpha: null, beta: 99 },
      activeDiscountPeakBpsById: { alpha: null, beta: 1_200 },
    });
    expect(Object.keys(normalized.safetyScoreV9DirectionalPeg!.pegScoreById)).toEqual(["alpha", "beta"]);
  });

  it("rejects a peg-score row set that does not match the captured peg rows", () => {
    const input = draft(makeV9TwoAssetFixedInput());
    expect(() =>
      normalizeFixedInput({
        ...input,
        safetyScoreV9DirectionalPeg: directional({ pegScoreById: { alpha: 90 } }),
      }),
    ).toThrow(/V9 directional peg score rows mismatch: missing=beta/);

    expect(() =>
      normalizeFixedInput({
        ...input,
        safetyScoreV9DirectionalPeg: directional({ pegScoreById: { alpha: 90, beta: 90, gamma: 90 } }),
      }),
    ).toThrow(/unexpected=gamma/);
  });

  it("rejects a discount row set that does not match the open-event peak rows", () => {
    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput()),
        safetyScoreV9DirectionalPeg: directional({ activeDiscountPeakBpsById: { alpha: 1_200 } }),
      }),
    ).toThrow("V9 directional discount peak rows mismatch: missing=none; unexpected=alpha");

    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput({ activeDepegPeakBps: 700 })),
        safetyScoreV9DirectionalPeg: directional({ activeDiscountPeakBpsById: {} }),
      }),
    ).toThrow("V9 directional discount peak rows mismatch: missing=alpha; unexpected=none");
  });

  it("rejects a discount peak above its any-direction peak", () => {
    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput({ activeDepegPeakBps: 700 })),
        safetyScoreV9DirectionalPeg: directional({ activeDiscountPeakBpsById: { alpha: 1_200 } }),
      }),
    ).toThrow("V9 directional discount peak 1200 for alpha exceeds its any-direction peak 700");
  });

  it("rejects a score row whose availability differs from the captured peg row", () => {
    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput({ pegScore: null })),
        safetyScoreV9DirectionalPeg: directional({ pegScoreById: { alpha: 90 } }),
      }),
    ).toThrow("V9 directional peg score for alpha is 90 but the captured peg row is null");

    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput({ pegScore: 90 })),
        safetyScoreV9DirectionalPeg: directional({ pegScoreById: { alpha: null } }),
      }),
    ).toThrow("V9 directional peg score for alpha is null but the captured peg row is 90");
  });

  it("rejects a weighted score below the captured peg row", () => {
    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput({ pegScore: 90 })),
        safetyScoreV9DirectionalPeg: directional({ pegScoreById: { alpha: 89 } }),
      }),
    ).toThrow("V9 directional peg score 89 for alpha is below its captured peg row 90");
  });

  it.each([
    ["out-of-range premium weight", { premiumWeight: 1.25 }, /premiumWeight/],
    ["non-positive discount peak", { activeDiscountPeakBpsById: { alpha: 0 } }, /activeDiscountPeakBpsById\.alpha/],
    ["non-integer peg score", { pegScoreById: { alpha: 90.5 } }, /pegScoreById\.alpha/],
  ] as const)("rejects a %s", (_label, overrides, message) => {
    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput({ activeDepegPeakBps: 700 })),
        safetyScoreV9DirectionalPeg: { ...directional(), ...overrides },
      }),
    ).toThrow(message);
  });

  it("rejects an object key outside the directional contract", () => {
    expect(() =>
      normalizeFixedInput({
        ...draft(makeV9FixedInput()),
        safetyScoreV9DirectionalPeg: { ...directional(), activePremiumPeakBpsById: { alpha: 1_619 } },
      }),
    ).toThrow(/Malformed fixed report-card input at safetyScoreV9DirectionalPeg/);
  });

  it("round-trips the directional ingress through the fixed-input cache envelope", async () => {
    const input = createReportCardsFixedInput({
      ...(draft(makeV9FixedInput({ activeDepegPeakBps: 1_200 })) as ReportCardsFixedInputDraft),
      safetyScoreV9DirectionalPeg: directional({ activeDiscountPeakBpsById: { alpha: 1_200 } }),
    });
    const entry = await buildReportCardsFixedInputCacheEntry(input);

    await expect(parseReportCardsFixedInputCacheValue(entry.value)).resolves.toEqual(input);
  });
});
