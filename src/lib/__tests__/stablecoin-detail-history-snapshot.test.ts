import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { DepegEventEntry } from "@shared/types/peg";
import {
  admitDepegLedger,
  buildStablecoinDetailHistorySnapshot,
  readAdmittedDepegLedger,
  isEligibleForStablecoinDetailHistory,
} from "../stablecoin-detail-history-snapshot";
import { STABLECOIN_DETAIL_HISTORY_PILOT_IDS } from "../presentation-pilots.mjs";
import {
  depegLedgerCaptureId,
  DEPEG_LEDGER_CAPTURE_RELATIVE_PATH,
} from "../../../scripts/lib/depeg-ledger-capture";
import { DDRR_PUBLIC_WARNING, type DdrrResponse, type DdrrRow } from "@shared/types/depeg-resolver-review";
import { summarizeDdrrRows } from "@shared/lib/depeg-resolver-review";
import { projectDdrTrackRecordSummary } from "../stablecoin-detail-ddr-track-record-client";

describe("Stablecoin detail history", () => {
  const CAPTURE_ID = `sha256:${"a".repeat(64)}`;
  const CAPTURE_STARTED_AT = "2026-10-17T23:57:51.608Z";
  const CAPTURE_OBSERVED_AT = "2026-10-17T23:58:10.527Z";
  const CAPTURE_NOW_SECONDS = Math.floor(Date.parse("2026-10-28T00:00:00Z") / 1000);
  const NO_PERMANENT_PAGES: ReadonlySet<string> = new Set();

  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
  });

  function makeCoin(overrides: Partial<Pick<StablecoinMeta, "id" | "symbol" | "status">> & {
    navToken?: boolean;
  } = {}) {
    const { navToken = false, ...coinOverrides } = overrides;
    return {
      id: "usdt-tether",
      symbol: "USDT",
      status: "active" as const,
      flags: { navToken } as StablecoinMeta["flags"],
      ...coinOverrides,
    };
  }

  function makeEntry(overrides: Partial<DepegEventEntry> = {}): DepegEventEntry {
    return {
      id: 1,
      stablecoinId: "usdt-tether",
      symbol: "USDT",
      pegType: "peggedUSD",
      direction: "below",
      peakDeviationBps: -120,
      startedAt: 1_700_000_000,
      endedAt: 1_700_086_400,
      startPrice: 0.99,
      peakPrice: 0.988,
      recoveryPrice: 1,
      pegReference: 1,
      source: "backfill",
      constituentEventCount: 1,
      confirmationSources: null,
      pendingReason: null,
      closeReason: "recovered-primary",
      priceCoverage: null,
      provenance: null,
      slug: "usdt-2023-11-14",
      ...overrides,
    };
  }

  function makeLedger(entries: readonly DepegEventEntry[], overrides: { eventCount?: number } = {}) {
    return admitDepegLedger({
      entries,
      capture: {
        schemaVersion: 1,
        captureId: CAPTURE_ID,
        observationStartedAtISO: CAPTURE_STARTED_AT,
        observedAtISO: CAPTURE_OBSERVED_AT,
        sourceUrl: "https://api.pharos.watch/api/depeg-events",
        methodologyVersionLabel: "v6.34",
        eventCount: overrides.eventCount ?? entries.length,
        apiTotal: overrides.eventCount ?? entries.length,
      },
      nowSeconds: CAPTURE_NOW_SECONDS,
    });
  }

  function build(
    entries: readonly DepegEventEntry[],
    {
      coin = makeCoin(),
      permanentPageSlugs = NO_PERMANENT_PAGES,
    }: {
      coin?: ReturnType<typeof makeCoin>;
      permanentPageSlugs?: ReadonlySet<string>;
    } = {},
  ) {
    return buildStablecoinDetailHistorySnapshot({
      coin,
      permanentPageSlugs,
      ledger: makeLedger(entries),
    });
  }

  async function makeCaptureDir(entries: readonly DepegEventEntry[], captureOverrides: Record<string, unknown> = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pharos-depeg-ledger-"));
    tempDirs.push(dir);
    await writeFile(path.join(dir, "2023.json"), JSON.stringify(entries));
    await mkdir(path.join(dir, "metadata"), { recursive: true });
    await writeFile(path.join(dir, DEPEG_LEDGER_CAPTURE_RELATIVE_PATH), JSON.stringify({
      schemaVersion: 1,
      captureId: depegLedgerCaptureId(dir),
      observationStartedAtISO: CAPTURE_STARTED_AT,
      observedAtISO: CAPTURE_OBSERVED_AT,
      sourceUrl: "https://api.pharos.watch/api/depeg-events",
      methodologyVersionLabel: "v6.34",
      eventCount: entries.length,
      apiTotal: entries.length,
      ...captureOverrides,
    }));
    return dir;
  }

  describe("stablecoin detail history snapshot", () => {
    it("counts only non-disputed archived incidents while still displaying the disputed rows", () => {
      const entries = [
        makeEntry({ id: 1, provenance: { auditVerdict: "disputed" } }),
        makeEntry({ id: 2, provenance: { auditVerdict: "false_positive" } }),
        makeEntry({ id: 3, provenance: { auditVerdict: "confirmed" } }),
        makeEntry({ id: 4, provenance: null }),
      ];
      const snapshot = build(entries);

      expect(snapshot).not.toBeNull();
      expect(snapshot!.recordedCount).toBe(2);
      expect(snapshot!.events.map((event) => event.id)).toEqual([4, 3, 2, 1]);
      expect(snapshot!.events.map((event) => event.provenance?.auditVerdict)).toEqual([
        undefined, "confirmed", "false_positive", "disputed",
      ]);
    });

    it("keeps the full per-coin ledger total while displaying the newest six", () => {
      const entries = Array.from({ length: 8 }, (_, index) => makeEntry({
        id: index + 1,
        startedAt: 1_700_000_000, // every event shares a clock, so id breaks the tie
      }));
      const snapshot = build(entries);

      expect(snapshot).not.toBeNull();
      expect(snapshot!.recordedCount).toBe(8);
      expect(snapshot!.events).toHaveLength(6);
      expect(snapshot!.events.map((event) => event.id)).toEqual([8, 7, 6, 5, 4, 3]);
      expect(snapshot!.earliestStartedAt).toBe(1_700_000_000);
      expect(snapshot!.latestStartedAt).toBe(1_700_000_000);
      expect(snapshot!.coverage).toBe("retained-ledger");
      expect(snapshot!.sourceGeneration).toBe(CAPTURE_ID);
      expect(snapshot!.capturedFrom).toBe(Math.floor(Date.parse(CAPTURE_STARTED_AT) / 1000));
      expect(snapshot!.capturedAt).toBe(Math.floor(Date.parse(CAPTURE_OBSERVED_AT) / 1000));
    });

    it("orders newest first with a stable id tie-break", () => {
      const snapshot = build([
        makeEntry({ id: 5, startedAt: 1_700_000_000 }),
        makeEntry({ id: 9, startedAt: 1_700_000_000 }),
        makeEntry({ id: 7, startedAt: 1_700_086_400 }),
      ]);
      expect(snapshot!.events.map((event) => event.id)).toEqual([7, 9, 5]);
    });

    it("returns null for a successfully read empty per-coin set", () => {
      const snapshot = build([makeEntry({ stablecoinId: "usdc-circle", symbol: "USDC" })]);
      expect(snapshot).toBeNull();
    });

    it.each([
      ["NAV", makeCoin({ navToken: true })],
      ["pre-launch", makeCoin({ status: "pre-launch" })],
      ["frozen", makeCoin({ status: "frozen" })],
      ["quarantined", makeCoin({ status: "quarantined" })],
      ["delisted", makeCoin({ status: "delisted" })],
      ["outside the pilot", makeCoin({ id: "usds-sky", symbol: "USDS" })],
    ] as const)("returns null for %s lifecycles", (_label, coin) => {
      expect(build([makeEntry()], { coin })).toBeNull();
      expect(isEligibleForStablecoinDetailHistory(coin, new Set([coin.id]))).toBe(_label === "outside the pilot");
    });

    it("keeps exactly the five pilot IDs", () => {
      expect([...STABLECOIN_DETAIL_HISTORY_PILOT_IDS].sort()).toEqual([
        "dai-makerdao",
        "fdusd-first-digital",
        "tusd-trueusd",
        "usdc-circle",
        "usdt-tether",
      ]);
    });

    it.each([
      ["open", { id: 1, endedAt: null }],
      ["recovered", { id: 2, closeReason: "recovered-primary" }],
      ["legacy_recovered", { id: 3, closeReason: null, recoveryPrice: 0.999 }],
      ["coverage_lost", { id: 4, closeReason: "coverage-lost-supply" }],
      ["superseded", { id: 5, closeReason: "superseded-direction" }],
      ["orphan", { id: 6, closeReason: "orphan-tracking-removed" }],
      ["unknown_closed", { id: 7, closeReason: null, recoveryPrice: null }],
    ] as const)("classifies %s through the shared closure authority", (closure, overrides) => {
      const snapshot = build([makeEntry(overrides)]);
      expect(snapshot!.events[0].closure).toBe(closure);
    });

    it("keeps an open record's duration null instead of measuring against build time", () => {
      const snapshot = build([makeEntry({ endedAt: null })]);
      expect(snapshot!.events[0].durationSeconds).toBeNull();
    });

    it("keeps a closed record's duration inside the ledger clock", () => {
      const snapshot = build([makeEntry({ startedAt: 1_700_000_000, endedAt: 1_700_003_600 })]);
      expect(snapshot!.events[0].durationSeconds).toBe(3_600);
    });

    it("uses analytic recovery for retained history and keeps a peer peak's basis", () => {
      const startedAt = 1_700_000_000;
      const endedAt = startedAt + 3600;
      const snapshot = build([
        makeEntry({ id: 1, startedAt, endedAt, analyticRecoveryAt: startedAt + 1800 }),
        makeEntry({ id: 2, startedAt, endedAt, analyticRecoveryAt: null, peakBasis: "peer-relative" }),
      ]);
      expect(snapshot?.events).toMatchObject([
        { id: 2, closure: "unknown_closed", durationSeconds: 3600, peakBasis: "peer-relative" },
        { id: 1, closure: "recovered", durationSeconds: 1800, endedAt },
      ]);
    });

    it("links only events that own a permanent page", () => {
      const snapshot = build([
        makeEntry({ id: 1, slug: "usdt-2023-03-11" }),
        makeEntry({ id: 2, slug: "usdt-thin-fragment", startedAt: 1_699_000_000 }),
      ], { permanentPageSlugs: new Set(["usdt-2023-03-11"]) });
      const [linked, unlinked] = snapshot!.events;
      expect(linked.href).toBe("/depeg/usdt-2023-03-11/");
      expect(unlinked.href).toBeNull();
    });

    it("carries available provenance and coverage without inventing absent fields", () => {
      const snapshot = build([
        makeEntry({
          id: 1,
          provenance: { sourceKind: "dex", auditVerdict: "confirmed" },
          priceCoverage: {
            intervals: [[1_700_000_000, 1_700_003_600]],
            atParIntervals: [],
            lastObservationKind: "trusted-off-peg",
            lastTrustedObservationAt: 1_700_003_600,
            gapStartedAt: null,
          },
        }),
        makeEntry({ id: 2, provenance: null, priceCoverage: null, startedAt: 1_699_000_000 }),
      ]);
      const [withEvidence, withoutEvidence] = snapshot!.events;
      expect(withEvidence.provenance).toEqual({ sourceKind: "dex", auditVerdict: "confirmed" });
      expect(withEvidence.coverage).toEqual({ lastObservationKind: "trusted-off-peg", intervalCount: 1 });
      expect(withoutEvidence.provenance).toBeNull();
      expect(withoutEvidence.coverage).toBeNull();
    });
  });

  describe("depeg ledger admission", () => {
    it("rejects a capture whose declared event count does not match the parsed shards", () => {
      expect(() => makeLedger([makeEntry()], { eventCount: 2 })).toThrow(/declares 2 records but 1/);
    });

    it("rejects duplicate incident ids", () => {
      expect(() => makeLedger([makeEntry({ id: 1 }), makeEntry({ id: 1 })])).toThrow(/duplicate incident id 1/);
    });

    it("rejects an event that starts after the capture clock", () => {
      expect(() => makeLedger([makeEntry({ startedAt: CAPTURE_NOW_SECONDS + 60 })])).toThrow(/starts after the capture clock/);
    });

    it("rejects a future capture clock", () => {
      expect(() => admitDepegLedger({
        entries: [makeEntry()],
        capture: {
          schemaVersion: 1,
          captureId: CAPTURE_ID,
          observationStartedAtISO: "2099-01-01T00:00:00.000Z",
          observedAtISO: "2099-01-01T00:00:10.000Z",
          sourceUrl: "https://api.pharos.watch/api/depeg-events",
          methodologyVersionLabel: "v6.34",
          eventCount: 1,
          apiTotal: 1,
        },
        nowSeconds: CAPTURE_NOW_SECONDS,
      })).toThrow(/future/);
    });

    it("verifies the capture hash against the exact shard bytes", async () => {
      const entries = [makeEntry()];
      const dir = await makeCaptureDir(entries);
      const admitted = readAdmittedDepegLedger({
        dataDir: dir,
        entries,
        nowSeconds: CAPTURE_NOW_SECONDS,
      });
      expect(admitted.capture.captureId).toBe(depegLedgerCaptureId(dir));
    });

    it("rejects a capture identity that does not match the shard bytes", async () => {
      const entries = [makeEntry()];
      const dir = await makeCaptureDir(entries, { captureId: `sha256:${"0".repeat(64)}` });
      expect(() => readAdmittedDepegLedger({
        dataDir: dir,
        entries,
        nowSeconds: CAPTURE_NOW_SECONDS,
      })).toThrow(/capture identity/);
    });

    it("rejects malformed capture metadata", async () => {
      const entries = [makeEntry()];
      const dir = await makeCaptureDir(entries);
      await writeFile(path.join(dir, DEPEG_LEDGER_CAPTURE_RELATIVE_PATH), "{not json");
      expect(() => readAdmittedDepegLedger({
        dataDir: dir,
        entries,
        nowSeconds: CAPTURE_NOW_SECONDS,
      })).toThrow();
    });
  });
});

const COIN = "lusd-liquity";

const BASE_ROW = {
  eventId: 1,
  currentEventId: 1,
  incidentKey: `${COIN}:below:1`,
  stablecoinId: COIN,
  symbol: "LUSD",
  name: "Liquity USD",
  pegCurrency: "USD",
  governance: "decentralized",
  direction: "below",
  startedAt: 1_700_000_000,
  eligibleAt: 1_700_000_600,
  sourceEventState: "recovered",
  terminalEvidenceAt: null,
  terminalEvidenceInterval: null,
  terminalEvidencePrecision: null,
} as const;

const PUBLICATION_CORE = {
  publicPredictionId: 7,
  assessmentId: 9,
  predictionMethodologyVersion: "4.0",
  predictionPolicyVersion: "sticky-24h-v1",
  lockedAt: 1_700_000_900,
  publishedAt: 1_700_001_000,
  publicationSnapshotToken: "snapshot-1",
} as const;

const ACTUAL_RECOVERED = {
  kind: "recovered",
  actualEndedAt: 1_700_010_000,
  actualRemainingSec: 9000,
  terminalEvidenceAt: null,
  terminalEvidenceInterval: null,
  terminalEvidencePrecision: null,
  reviewedAt: 1_700_010_100,
} as const;

function predictionRow(overrides: Record<string, unknown> = {}): DdrrRow {
  return {
    ...BASE_ROW,
    ...PUBLICATION_CORE,
    kind: "prediction_review",
    predictionState: "frozen",
    frozen: {
      resolutionTier: "recovery_likely",
      predictedRemainingSec: 3600,
      iqrRemainingSec: [1800, 7200],
      horizonCells: [],
      stratum: null,
      factors: [],
    },
    actual: ACTUAL_RECOVERED,
    verdictReview: "correct_recoverable",
    durationReview: "inside_band",
    horizonReviews: [],
    predictedRemainingSec: 3600,
    actualRemainingSec: 9000,
    signedDurationErrorSec: -3600,
    absoluteDurationErrorSec: 3600,
    medianReview: null,
    withinIqr: true,
    ...overrides,
  } as unknown as DdrrRow;
}

function noCallRow(overrides: Record<string, unknown> = {}): DdrrRow {
  return {
    ...BASE_ROW,
    ...PUBLICATION_CORE,
    kind: "no_call_review",
    predictionState: "no_call",
    missingReasons: ["insufficient_signal"],
    actual: ACTUAL_RECOVERED,
    verdictReview: "unscored_insufficient_signal",
    durationReview: "duration_unscored",
    horizonReviews: [],
    ...overrides,
  } as unknown as DdrrRow;
}

function coverageRow(overrides: Record<string, unknown> = {}): DdrrRow {
  return {
    ...BASE_ROW,
    kind: "coverage",
    predictionState: "missed_lock_recovered",
    actualOutcome: "recovered",
    actualEndedAt: 1_700_010_000,
    terminalEvidenceSourceDate: null,
    coverageCause: "lock_missed",
    operationalCoverageCause: null,
    outcomeQualityState: "classified",
    reason: null,
    failedPublication: null,
    ...overrides,
  } as unknown as DdrrRow;
}

function invalidatedRow(overrides: Record<string, unknown> = {}): DdrrRow {
  return {
    ...BASE_ROW,
    ...PUBLICATION_CORE,
    kind: "invalidated_prediction",
    predictionState: "invalidated",
    originalKind: "prediction",
    originalOutcome: { kind: "prediction" },
    latestErratum: { reason: "source_event_repair" },
    errataCount: 2,
    errataHistory: [],
    ...overrides,
  } as unknown as DdrrRow;
}

function response(
  rows: DdrrRow[],
  meta: Record<string, unknown> | null = {},
  summary = summarizeDdrrRows(rows),
): DdrrResponse {
  return {
    _meta: meta === null ? undefined : { computedAt: 1_700_100_000, publicWarning: DDRR_PUBLIC_WARNING, ...meta },
    summary,
    rows,
    methodology: {},
  } as unknown as DdrrResponse;
}

describe("projectDdrTrackRecordSummary", () => {
  it("returns null without data, rows, or a coin id", () => {
    expect(projectDdrTrackRecordSummary(undefined, COIN)).toBeNull();
    expect(projectDdrTrackRecordSummary(response([]), COIN)).toBeNull();
    expect(projectDdrTrackRecordSummary(response([predictionRow()]), "")).toBeNull();
    expect(projectDdrTrackRecordSummary({ rows: null } as unknown as DdrrResponse, COIN)).toBeNull();
  });

  it("ignores rows belonging to other coins", () => {
    expect(
      projectDdrTrackRecordSummary(response([predictionRow({ stablecoinId: "usdc-circle" })]), COIN),
    ).toBeNull();
  });

  it("returns null for coins carrying only coverage rows", () => {
    expect(projectDdrTrackRecordSummary(response([coverageRow(), coverageRow({ eventId: 2 })]), COIN)).toBeNull();
  });

  it("keeps authoritative counts and median unchanged as the public sample shrinks", () => {
    const cohort = [
      predictionRow({ eventId: 1, absoluteDurationErrorSec: 3600 }),
      predictionRow({ eventId: 2, verdictReview: "false_terminal", absoluteDurationErrorSec: 10_800 }),
      coverageRow({ eventId: 3 }),
    ];
    const summary = summarizeDdrrRows(cohort);
    for (const sample of [cohort, cohort.slice(0, 1), []]) {
      const record = projectDdrTrackRecordSummary(response(sample, {}, summary), COIN)!;
      expect(record).toMatchObject({
        reviewedForecastCount: 2, scoredCount: 2, correctCount: 1, missCount: 1,
        notCalledCount: 1, durationScoredCount: 2, medianAbsoluteDurationErrorLabel: "2h",
        hiddenIncidentCount: 3 - sample.length, incidentSampleIncomplete: sample.length < cohort.length,
      });
    }
  });

  it("withholds aggregates from retained snapshots without a producer coin summary", () => {
    const summary = summarizeDdrrRows([predictionRow()]);
    delete summary.byStablecoin;
    expect(projectDdrTrackRecordSummary(response([predictionRow()], {}, summary), COIN)).toBeNull();
  });

  it("discloses a bounded producer cohort independently of the public sample", () => {
    const record = projectDdrTrackRecordSummary(response([predictionRow()], { incidentRowsTruncated: true }), COIN)!;
    expect(record.incidentSourceLimited).toBe(true);
    expect(record.incidentSampleIncomplete).toBe(false);
  });

  it("aggregates verdict counts, the median duration miss, and the reviewed stamp", () => {
    const record = projectDdrTrackRecordSummary(
      response([
        predictionRow({ eventId: 1, absoluteDurationErrorSec: 3600 }),
        predictionRow({ eventId: 2, verdictReview: "false_terminal", absoluteDurationErrorSec: 10_800 }),
        predictionRow({ eventId: 3, verdictReview: "pending", absoluteDurationErrorSec: null }),
        noCallRow({ eventId: 4 }),
        coverageRow({ eventId: 5 }),
        invalidatedRow({ eventId: 6 }),
      ]),
      COIN,
    );

    expect(record).not.toBeNull();
    expect(record!.reviewedForecastCount).toBe(3);
    expect(record!.scoredCount).toBe(2);
    expect(record!.correctCount).toBe(1);
    expect(record!.missCount).toBe(1);
    expect(record!.pendingCount).toBe(1);
    expect(record!.noCallCount).toBe(1);
    expect(record!.notCalledCount).toBe(1);
    expect(record!.invalidatedCount).toBe(1);
    expect(record!.durationScoredCount).toBe(2);
    // median of [3600, 10800] = 7200s
    expect(record!.medianAbsoluteDurationErrorLabel).toBe("2h");
    expect(record!.reviewedAt).toBe("2023-11-16");
    expect(record!.publicWarning).toBe(DDRR_PUBLIC_WARNING);
    expect(record!.lede).toContain("3 frozen DDR forecasts");
    expect(record!.lede).toContain("1 of 2 scored recovery calls correct");
    expect(record!.lede).toContain("Median duration miss 2h");
    expect(record!.lede).toContain("1 incident carried no published call");
  });

  it("tones the header chip by the scored record", () => {
    const allCorrect = projectDdrTrackRecordSummary(response([predictionRow()]), COIN)!;
    expect(allCorrect.chipLabel).toBe("1/1 correct");
    expect(allCorrect.chipToneClass).toContain("emerald");

    const mixed = projectDdrTrackRecordSummary(
      response([predictionRow(), predictionRow({ eventId: 2, verdictReview: "false_recoverable" })]),
      COIN,
    )!;
    expect(mixed.chipLabel).toBe("1/2 correct");
    expect(mixed.chipToneClass).toContain("amber");

    const allWrong = projectDdrTrackRecordSummary(
      response([predictionRow({ verdictReview: "false_terminal" })]),
      COIN,
    )!;
    expect(allWrong.chipLabel).toBe("0/1 correct");
    expect(allWrong.chipToneClass).toContain("red");

    const maturing = projectDdrTrackRecordSummary(
      response([predictionRow({ verdictReview: "pending" })]),
      COIN,
    )!;
    expect(maturing.chipLabel).toBe("1 maturing");
    expect(maturing.chipToneClass).toContain("sky");

    const unscored = projectDdrTrackRecordSummary(response([noCallRow()]), COIN)!;
    expect(unscored.chipLabel).toBe("Unscored");
    expect(unscored.lede).toContain("No frozen DDR forecast");
  });

  it("claims grading only for the forecasts that were actually scored", () => {
    const pendingOnly = projectDdrTrackRecordSummary(
      response([predictionRow({ verdictReview: "pending" })]),
      COIN,
    )!;
    expect(pendingOnly.lede).toContain("1 frozen DDR forecast published for this coin");
    expect(pendingOnly.lede).not.toContain("graded against the confirmed outcome");

    const mixed = projectDdrTrackRecordSummary(
      response([
        predictionRow({ eventId: 1 }),
        predictionRow({ eventId: 2, verdictReview: "pending" }),
      ]),
      COIN,
    )!;
    expect(mixed.lede).toContain("2 frozen DDR forecasts published for this coin.");
    expect(mixed.lede).not.toContain("graded against the confirmed outcome");
    expect(mixed.lede).toContain("1 of 1 scored recovery call correct");

    const fullyScored = projectDdrTrackRecordSummary(
      response([predictionRow({ eventId: 1 }), predictionRow({ eventId: 2 })]),
      COIN,
    )!;
    expect(fullyScored.lede).toContain("graded against the confirmed outcome");
  });

  it("orders incidents newest first and folds the tail into a hidden count", () => {
    const rows = Array.from({ length: 8 }, (_, index) =>
      predictionRow({ eventId: index + 1, startedAt: 1_700_000_000 + index * 86_400 }),
    );
    const record = projectDdrTrackRecordSummary(response(rows), COIN)!;

    expect(record.incidents).toHaveLength(6);
    expect(record.hiddenIncidentCount).toBe(2);
    expect(record.incidents.map((incident) => incident.startedAt)).toEqual([
      1_700_604_800, 1_700_518_400, 1_700_432_000, 1_700_345_600, 1_700_259_200, 1_700_172_800,
    ]);
    expect(record.incidents[0]!.dateLabel).toBe("2023-11-21");
  });

  it("labels each incident with the /depeg outcome vocabulary", () => {
    const record = projectDdrTrackRecordSummary(
      response([
        predictionRow({ eventId: 1, signedDurationErrorSec: 7200, durationReview: "median_late_by" }),
        noCallRow({ eventId: 2, startedAt: BASE_ROW.startedAt - 100 }),
        coverageRow({ eventId: 3, startedAt: BASE_ROW.startedAt - 200, sourceEventState: "active", actualOutcome: "still_open" }),
        invalidatedRow({ eventId: 4, startedAt: BASE_ROW.startedAt - 300 }),
      ]),
      COIN,
    )!;

    const [prediction, noCall, coverage, invalidated] = record.incidents;
    expect(prediction!.outcomeLabel).toBe("Correct recoverable");
    expect(prediction!.outcomeToneClass).toContain("emerald");
    expect(prediction!.actualOutcomeLabel).toBe("recovered");
    expect(prediction!.durationLabel).toBe("+2h late vs median");
    expect(prediction!.erratumLabel).toBeNull();

    expect(noCall!.outcomeLabel).toBe("no-call");
    expect(noCall!.durationLabel).toBe("unscored");

    expect(coverage!.outcomeLabel).toBe("missed recovered");
    expect(coverage!.actualOutcomeLabel).toBe("still open");

    expect(invalidated!.outcomeLabel).toBe("invalidated");
    expect(invalidated!.erratumLabel).toBe("2 errata");
    expect(
      projectDdrTrackRecordSummary(response([invalidatedRow({ errataCount: 1 }), predictionRow({ eventId: 9 })]), COIN)!
        .incidents.find((incident) => incident.outcomeLabel === "invalidated")!.erratumLabel,
    ).toBe("1 erratum");
  });

  it("renders a negative duration miss with a signed minus", () => {
    const record = projectDdrTrackRecordSummary(response([predictionRow()]), COIN)!;
    expect(record.incidents[0]!.durationLabel).toBe("−1h inside band");
  });

  it("drops malformed rows and falls back to the public warning", () => {
    const record = projectDdrTrackRecordSummary(
      response(
        [
          predictionRow(),
          predictionRow({ eventId: 2, startedAt: Number.NaN }),
          null as unknown as DdrrRow,
          predictionRow({ eventId: 3, stablecoinId: undefined }),
        ],
        null,
        summarizeDdrrRows([predictionRow()]),
      ),
      COIN,
    )!;

    expect(record.reviewedForecastCount).toBe(1);
    expect(record.incidents).toHaveLength(1);
    expect(record.reviewedAt).toBeNull();
    expect(record.publicWarning).toBe(DDRR_PUBLIC_WARNING);
  });
});
