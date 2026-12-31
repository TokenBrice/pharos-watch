import { describe, expect, it } from "vitest";
import {
  CORE_STABLECOIN_AGGREGATE_UNIVERSE,
  CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1,
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
} from "@shared/lib/stablecoins/aggregate-universe";
import {
  assessStablecoinChartContinuityWithCutover as checkContinuity,
  chartQuarantinesForPublication,
  parseStablecoinChartsPerimeterRecord,
  REVIEWED_CHART_BUCKET_REBASELINES,
  type ReviewedChartBucketRebaseline,
  STABLECOIN_CHART_CONTINUITY_THRESHOLDS,
  withholdQuarantinedChartBuckets,
} from "../stablecoin-charts-continuity";
import type { StablecoinChartPoint } from "@shared/types/supply";
import { StablecoinChartResponseSchema } from "@shared/types/supply";
import { normalizeStablecoinChartBuckets, normalizeStablecoinChartDateSeconds, normalizeStablecoinChartPoints } from "../stablecoin-charts-payload";
import { ACTIVE_META_BY_ID, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC } from "@shared/lib/rate-series";
import {
  buildDateFencedSupplementalChartConfigs,
  mergeStructuralSupplementalHistoryIntoCharts,
  STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS,
} from "../stablecoin-charts-reconciliation";

const currentPerimeter = { previousUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE, nextUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE };
const DAY = 86_400;
const NOW = 1_790_000_000;
/** Retired December 2026 CAD review, kept as a fixture for a multi-day reviewed ramp. */
const CAD_REVIEW: ReviewedChartBucketRebaseline = {
  bucket: "peggedCAD", previousUsd: 7_565_234, baselineUsd: 22_023_779.99,
  intervalRangeUsd: {
    fromDate: Date.UTC(2026, 11, 9) / 1000, throughDate: Date.UTC(2026, 11, 12, 23, 59, 59) / 1000,
    minUsd: 20_363_646, maxUsd: 22_464_256,
  },
  reviewedAt: Date.UTC(2026, 11, 12, 3, 2) / 1000, expiresAt: Date.UTC(2026, 11, 19, 3, 2) / 1000,
  evidenceUrls: ["https://stablecoins.llama.fi/stablecoin/387"], reason: "fixture",
};
const assess = (previous: readonly StablecoinChartPoint[], next: readonly StablecoinChartPoint[]) =>
  checkContinuity(previous, next).blockingFindings;

function points(count: number, oldest: number, buckets: StablecoinChartPoint["totalCirculatingUSD"] = { peggedUSD: 100 }): StablecoinChartPoint[] {
  return Array.from({ length: count }, (_, index) => ({
    date: oldest + index * DAY,
    totalCirculatingUSD: { ...buckets },
  }));
}

describe("stablecoin chart continuity", () => {
  it("accepts a publication that preserves point count, span and buckets", () => {
    const previous = points(60, NOW - 60 * DAY);
    const next = points(61, NOW - 60 * DAY);
    expect(assess(previous, next)).toEqual([]);
  });

  it("flags a point-count collapse below the continuity share", () => {
    const previous = points(100, NOW - 100 * DAY);
    const next = points(
      Math.floor(100 * STABLECOIN_CHART_CONTINUITY_THRESHOLDS.minPointShare) - 1,
      NOW - 20 * DAY,
    );
    const findings = assess(previous, next);
    expect(findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining(["point-count-collapse", "history-start-truncated"]),
    );
  });

  it("flags a truncated history even when the point count stays above the share", () => {
    const previous = points(100, NOW - 900 * DAY);
    const next = points(100, NOW - 100 * DAY);
    expect(assess(previous, next)).toContainEqual(
      expect.objectContaining({ code: "history-start-truncated" }),
    );
  });

  it("flags a missing currency bucket and a per-bucket value jump", () => {
    const previous = points(30, NOW - 30 * DAY, { peggedUSD: 100, peggedEUR: 50 });
    const next = points(30, NOW - 30 * DAY, { peggedUSD: 500 });
    const findings = assess(previous, next);
    expect(findings).toContainEqual(expect.objectContaining({ code: "bucket-missing", bucket: "peggedEUR" }));
    expect(findings).toContainEqual(expect.objectContaining({ code: "bucket-value-drift", bucket: "peggedUSD" }));
    expect(assess(previous, points(30, NOW - 30 * DAY, { peggedUSD: null, peggedEUR: 50 }))).toEqual([
      { code: "bucket-missing", previous: 1, next: 0, bucket: "peggedUSD" },
    ]);
  });

  it("treats an absent baseline as no finding but a truly empty candidate as a collapse", () => {
    expect(assess([], points(10, NOW))).toEqual([]);
    expect(assess(points(10, NOW), [])).toEqual([
      { code: "point-count-collapse", previous: 10, next: 0 },
    ]);
  });

  it("accepts non-USD drift only on forward v1 -> v2 cutover and blocks v2 -> v1, peggedUSD drift, truncation, and invalid values", () => {
    const previous = points(60, NOW - 60 * DAY, { peggedUSD: 250, peggedEUR: 100, peggedGBP: 50, peggedCHF: 10 });
    const next = points(61, NOW - 60 * DAY, { peggedUSD: 240, peggedEUR: 23, peggedGBP: 14 });
    // EUR -77%, GBP -72%, CHF removed: accepted once across forward v1 -> v2 cutover.
    const forward = { previousUniverse: "core-stablecoins-v1", nextUniverse: "core-stablecoins-v2" } as const;
    const reverse = { previousUniverse: "core-stablecoins-v2", nextUniverse: "core-stablecoins-v1" } as const;
    const cutover = checkContinuity(previous, next, forward);
    expect(cutover.blockingFindings).toEqual([]);
    expect(cutover.acceptedCutoverFindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "bucket-value-drift", bucket: "peggedEUR" }),
      expect.objectContaining({ code: "bucket-value-drift", bucket: "peggedGBP" }),
      expect.objectContaining({ code: "bucket-missing", bucket: "peggedCHF" }),
    ]));

    // Same universe (next run after cutover): drift is quarantined per bucket, removal blocks.
    const sameUniverse = checkContinuity(previous, next, currentPerimeter);
    expect(sameUniverse.acceptedCutoverFindings).toEqual([]);
    expect(sameUniverse.blockingFindings.map((f) => f.bucket)).toEqual(["peggedCHF"]);
    expect(sameUniverse.quarantinedFindings.map((f) => f.bucket)).toEqual(["peggedEUR", "peggedGBP"]);

    // Backward v2 -> v1 regression blocks unconditionally (with or without bucket drift).
    const reverseCalm = checkContinuity(previous, points(61, NOW - 60 * DAY, { peggedUSD: 250, peggedEUR: 100, peggedGBP: 50, peggedCHF: 10 }), reverse);
    expect(reverseCalm.acceptedCutoverFindings).toEqual([]);
    expect(reverseCalm.blockingFindings).toContainEqual({
      code: "perimeter-universe-regression",
      previous: 2,
      next: 1,
    });
    const reverseDrift = checkContinuity(previous, next, reverse);
    expect(reverseDrift.acceptedCutoverFindings).toEqual([]);
    expect(reverseDrift.blockingFindings.map((f) => f.code)).toEqual(["perimeter-universe-regression", "bucket-missing"]);

    // peggedUSD value drift stays fail-closed even on the forward v1 -> v2 cutover.
    const usdCollapse = checkContinuity(
      previous,
      points(61, NOW - 60 * DAY, { peggedUSD: 50, peggedEUR: 23, peggedGBP: 14 }),
      forward,
    );
    expect(usdCollapse.blockingFindings).toEqual([
      { code: "bucket-value-drift", previous: 250, next: 50, bucket: "peggedUSD" },
    ]);
    expect(usdCollapse.acceptedCutoverFindings.map((f) => f.bucket)).toEqual(
      expect.arrayContaining(["peggedEUR", "peggedGBP", "peggedCHF"]),
    );

    // Truncation, negative values, and peggedUSD disappearance remain blocking even on cutover.
    const truncated = points(20, NOW - 20 * DAY, { peggedEUR: -5 });
    const badCutover = checkContinuity(previous, truncated, forward);
    expect(badCutover.blockingFindings.map((f) => f.code)).toEqual(
      expect.arrayContaining(["point-count-collapse", "bucket-missing", "bucket-value-drift"]),
    );
    expect(badCutover.blockingFindings).toContainEqual(
      expect.objectContaining({ code: "bucket-missing", bucket: "peggedUSD" }),
    );
  });

  it("parses valid perimeter cache records and rejects malformed or non-forward acceptedFromUniverse", () => {
    const valid = {
      universe: "core-stablecoins-v2",
      cutoverDate: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
      acceptedFromUniverse: "core-stablecoins-v1",
      acceptedAt: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
    };
    const parse = (record: object) => parseStablecoinChartsPerimeterRecord(JSON.stringify(record));
    expect(parse(valid)).toEqual(valid);
    expect(parseStablecoinChartsPerimeterRecord("{bad-json")).toBeNull();
    for (const change of [
      { universe: "unknown", acceptedFromUniverse: undefined },
      { cutoverDate: "not-a-date", acceptedFromUniverse: undefined },
      { acceptedFromUniverse: "unknown" },
      { acceptedFromUniverse: valid.universe },
      { universe: "core-stablecoins-v1", acceptedFromUniverse: "core-stablecoins-v2" },
    ]) expect(parse({ ...valid, ...change })).toBeNull();
  });

  it("accepts only the reviewed v2 bucket and value pair during its review window", () => {
    const review = CAD_REVIEW;
    const options = { ...currentPerimeter, nowSec: review.reviewedAt, rebaselines: [review] };
    const previous = points(60, NOW - 60 * DAY, { peggedUSD: 100, peggedCAD: 7_565_234 });
    const next = points(61, NOW - 60 * DAY, { peggedUSD: 101, peggedCAD: 22_023_780 });
    const drift = { code: "bucket-value-drift", bucket: "peggedCAD", previous: 7_565_234, next: 22_023_780 };
    expect(checkContinuity(previous, next, options)).toEqual({
      blockingFindings: [],
      acceptedCutoverFindings: [],
      acceptedRebaselineFindings: [drift],
      quarantinedFindings: [],
    });
    const quarantined = [{ ...drift, baselineDate: NOW - DAY }];
    for (const inactive of [
      { nowSec: review.reviewedAt - 1 },
      { nowSec: review.expiresAt },
      { rebaselines: [{ ...review, previousUsd: review.previousUsd * 0.97 }] },
      { rebaselines: [{ ...review, baselineUsd: review.baselineUsd * 1.03 }] },
      { rebaselines: [{ ...review, baselineUsd: Infinity }] },
    ]) {
      expect(checkContinuity(previous, next, { ...options, ...inactive })).toMatchObject({
        blockingFindings: [],
        acceptedRebaselineFindings: [],
        quarantinedFindings: quarantined,
      });
    }
    const truncated = points(10, NOW - 10 * DAY, { peggedUSD: 40, peggedCAD: drift.next });
    const otherBucket = points(60, NOW - 60 * DAY, { peggedUSD: 100, peggedCAD: drift.previous, peggedEUR: 50 });
    expect(checkContinuity(otherBucket, truncated, {
      ...options,
      rebaselines: [review, { ...review, bucket: "peggedUSD", previousUsd: 100, baselineUsd: 40 }],
    })).toMatchObject({
      acceptedRebaselineFindings: [],
      blockingFindings: [
        { code: "point-count-collapse" },
        { code: "history-start-truncated" },
        { code: "bucket-value-drift", bucket: "peggedUSD" },
        { code: "bucket-missing", bucket: "peggedEUR" },
      ],
    });
    expect(checkContinuity(
      otherBucket,
      points(61, NOW - 60 * DAY, { peggedUSD: 100, peggedCAD: drift.next, peggedEUR: null }),
      options,
    )).toMatchObject({
      blockingFindings: [],
      acceptedRebaselineFindings: [],
      quarantinedFindings: quarantined,
    });
    expect(checkContinuity(previous, next, {
      ...options, nextUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1,
    })).toMatchObject({
      blockingFindings: [{ code: "perimeter-universe-regression" }],
      acceptedRebaselineFindings: [],
    });
  });

  it("keeps withheld non-USD drift quarantined against its last accepted value", () => {
    const previous = points(60, NOW - 60 * DAY, { peggedUSD: 1, peggedCAD: 10 });
    const next = [...previous, ...points(2, NOW, { peggedUSD: 2, peggedCAD: 4 })];
    const publish = (baseline: StablecoinChartPoint[]) =>
      withholdQuarantinedChartBuckets(next, checkContinuity(baseline, next, currentPerimeter).quarantinedFindings);
    const first = publish(previous);
    expect(first.slice(-3).map((point) => point.totalCirculatingUSD)).toEqual([
      { peggedUSD: 1, peggedCAD: 10 }, { peggedUSD: 2, peggedCAD: null }, { peggedUSD: 2, peggedCAD: null },
    ]);
    expect(publish(first)).toEqual(first);
  });

  it("releases a recovered interval, even after expiry, only while a later review of the same step holds", () => {
    const review = { ...CAD_REVIEW, reviewedAt: NOW - 4 * DAY, expiresAt: NOW - 2 * DAY };
    const held = { bucket: review.bucket, previous: review.previousUsd, baselineDate: NOW - 4 * DAY, throughDate: NOW - DAY };
    const publish = (other: Partial<typeof review>, value: number | null = review.baselineUsd * 1.1) => chartQuarantinesForPublication(
      [held],
      [],
      [
        { date: NOW - 3 * DAY, totalCirculatingUSD: { peggedUSD: 1, [review.bucket]: review.baselineUsd } },
        { date: NOW - 2 * DAY, totalCirculatingUSD: { peggedUSD: 1, [review.bucket]: review.baselineUsd } },
        { date: held.throughDate, totalCirculatingUSD: { peggedUSD: 1, [review.bucket]: review.baselineUsd } },
        ...points(1, NOW, { peggedUSD: 1, [review.bucket]: value }),
      ],
      held.throughDate,
      [{ ...review, ...other }],
    );
    expect(publish({})).toEqual([]);
    for (const [unrelated, value] of [
      [{ reviewedAt: held.baselineDate - 1 }],
      [{ bucket: "peggedEUR" }],
      [{ previousUsd: review.previousUsd / 0.97 }],
      [{}, review.previousUsd], // The provider reverted, so the rejected spike stays withheld.
    ] as const) expect(publish(unrelated, value)).toEqual([held]);
    expect(publish({}, null)).toEqual([{ ...held, throughDate: NOW }]);
  });

  it("keeps an unrelated, out-of-tolerance, null, or omitted rejected excursion withheld even inside the reviewed band", () => {
    const review = CAD_REVIEW;
    const baselineDate = review.reviewedAt - 3 * DAY;
    const held = { bucket: review.bucket, previous: review.previousUsd, baselineDate, throughDate: baselineDate + DAY };
    const at = (date: number, peggedCAD: number | null) => ({ date, totalCirculatingUSD: { peggedUSD: 1, peggedCAD } });
    const recovery = at(held.throughDate + DAY, 12_000_000);
    // $100M spike and $40M (within generic 0.5–2× of $22.02M but outside ±2% review tolerance) both stay withheld.
    expect(chartQuarantinesForPublication([held], [], [at(held.throughDate, 100_000_000), recovery], held.throughDate, [review])).toEqual([held]);
    expect(chartQuarantinesForPublication([held], [], [at(held.throughDate, 40_000_000), recovery], held.throughDate, [review])).toEqual([held]);
    // Null or omitted held date retains the quarantine across runs so a later $100M replay cannot publish unreviewed.
    expect(chartQuarantinesForPublication([held], [], [at(held.throughDate, null), recovery], held.throughDate, [review])).toEqual([held]);
    expect(chartQuarantinesForPublication([held], [], [recovery], held.throughDate, [review])).toEqual([held]);
    // An observation within the review's ±2% tolerance (or Dec 9–12 reviewed ramp bounds) positively proves the step.
    expect(chartQuarantinesForPublication([held], [], [at(held.throughDate, review.baselineUsd * 0.99), recovery], held.throughDate, [review])).toEqual([]);
    const dec11Date = Date.UTC(2026, 11, 11) / 1000;
    const dec11Held = { bucket: review.bucket, previous: review.previousUsd, baselineDate: dec11Date - DAY, throughDate: dec11Date };
    expect(chartQuarantinesForPublication([dec11Held], [], [at(dec11Date, 20_779_231), at(dec11Date + DAY, review.baselineUsd)], dec11Date, [review])).toEqual([]);
    // The same $20.78M value before Dec 9 or after Dec 12 stays quarantined (both ramp bounds enforced).
    const dec8Date = Date.UTC(2026, 11, 8) / 1000;
    const dec8Held = { bucket: review.bucket, previous: review.previousUsd, baselineDate: dec8Date - DAY, throughDate: dec8Date };
    expect(chartQuarantinesForPublication([dec8Held], [], [at(dec8Date, 20_779_231), recovery], dec8Date, [review])).toEqual([dec8Held]);
    const dec14Date = Date.UTC(2026, 11, 14) / 1000;
    const dec14Held = { bucket: review.bucket, previous: review.previousUsd, baselineDate: dec14Date - DAY, throughDate: dec14Date };
    expect(chartQuarantinesForPublication([dec14Held], [], [at(dec14Date, 20_779_231), at(dec14Date + DAY, review.baselineUsd)], dec14Date, [review])).toEqual([dec14Held]);
    // Omitted interior date (Dec 10 missing in a Dec 8–11 hold) keeps the hold so a subsequent $100M replay stays withheld.
    const dec9Date = Date.UTC(2026, 11, 9) / 1000;
    const dec10Date = Date.UTC(2026, 11, 10) / 1000;
    const dec12Date = Date.UTC(2026, 11, 12) / 1000;
    const multiHeld = { bucket: review.bucket, previous: review.previousUsd, baselineDate: dec8Date, throughDate: dec11Date };
    const run1Quarantines = chartQuarantinesForPublication(
      [multiHeld],
      [],
      [at(dec9Date, review.baselineUsd), at(dec11Date, review.baselineUsd), at(dec12Date, review.baselineUsd)],
      dec11Date,
      [review],
    );
    expect(run1Quarantines).toEqual([multiHeld]);
    const run2Published = withholdQuarantinedChartBuckets(
      [at(dec8Date, review.previousUsd), at(dec9Date, review.baselineUsd), at(dec10Date, 100_000_000), at(dec11Date, review.baselineUsd), at(dec12Date, review.baselineUsd)],
      run1Quarantines,
    );
    expect(run2Published.find((p) => p.date === dec10Date)?.totalCirculatingUSD.peggedCAD).toBeNull();
  });

  it("includes the exact 2% bounds for both chart re-baseline totals", () => {
    const review = CAD_REVIEW;
    const options = { ...currentPerimeter, nowSec: review.reviewedAt, rebaselines: [review] };
    for (const [previousFactor, nextFactor, accepted] of [
      [0.98, 0.98, true],
      [1.02, 1.02, true],
      [0.979999, 1, false],
      [1.020001, 1, false],
      [1, 0.979999, false],
      [1, 1.020001, false],
    ] as const) {
      const previous = review.previousUsd * previousFactor;
      const next = review.baselineUsd * nextFactor;
      const assessment = checkContinuity(
        points(1, NOW, { [review.bucket]: previous }),
        points(1, NOW, { [review.bucket]: next }),
        options,
      );
      const drift = { code: "bucket-value-drift", bucket: review.bucket, previous, next };
      expect(assessment.blockingFindings).toEqual([]);
      expect(assessment.quarantinedFindings).toEqual(accepted ? [] : [{ ...drift, baselineDate: NOW }]);
      expect(assessment.acceptedRebaselineFindings).toEqual(accepted ? [drift] : []);
    }
  });

  it("caps every chart re-baseline review window at 14 days", () => {
    for (const { bucket, reviewedAt, expiresAt } of REVIEWED_CHART_BUCKET_REBASELINES) {
      expect(expiresAt - reviewedAt, bucket).toBeGreaterThan(0);
      expect(expiresAt - reviewedAt, bucket).toBeLessThanOrEqual(14 * DAY);
    }
  });
});

describe("stablecoin chart bucket availability", () => {
  it("preserves malformed observations as null through normalization and the public schema", () => {
    const normalized = normalizeStablecoinChartPoints([
      { date: 100, totalCirculatingUSD: { peggedEUR: 6_000_000, peggedJPY: 1_000_000 } },
      { date: 200, totalCirculatingUSD: { peggedEUR: "bad-read", peggedJPY: Infinity } },
      { date: 300, totalCirculatingUSD: { peggedEUR: 0, peggedJPY: "0" } },
    ]);
    expect(normalized).toEqual([
      { date: 100, totalCirculatingUSD: { peggedEUR: 6_000_000, peggedJPY: 1_000_000 } },
      { date: 200, totalCirculatingUSD: { peggedEUR: null, peggedJPY: null } },
      { date: 300, totalCirculatingUSD: { peggedEUR: 0, peggedJPY: 0 } },
    ]);
    expect(StablecoinChartResponseSchema.parse(normalized)).toEqual(normalized);
    expect(normalizeStablecoinChartPoints(normalized)).toEqual(normalized);
  });

  it("does not invent zero for absent, blank, negative, or rejected buckets", () => {
    expect(normalizeStablecoinChartBuckets({ peggedEUR: 1_000_000, peggedJPY: "bad-read" })).toEqual({ peggedEUR: 1_000_000, peggedJPY: null });
    expect(normalizeStablecoinChartBuckets({ blank: "", negative: -1, missing: null })).toEqual({ blank: null, negative: null, missing: null });
    expect(normalizeStablecoinChartBuckets({})).toBeNull();
    expect(normalizeStablecoinChartBuckets(undefined)).toBeNull();
    expect(StablecoinChartResponseSchema.safeParse([{ date: 100, totalCirculatingUSD: { invalid: -1 } }]).success).toBe(false);
  });

  it("reads epoch-millisecond dates as seconds and rejects dates past the future-skew allowance", () => {
    const nowSec = 1_780_000_000;
    expect(normalizeStablecoinChartDateSeconds(nowSec * 1000)).toBe(nowSec);
    expect(normalizeStablecoinChartDateSeconds(String(nowSec))).toBe(nowSec);
    expect(normalizeStablecoinChartDateSeconds(nowSec + 60, nowSec)).toBe(nowSec + 60);
    expect(normalizeStablecoinChartDateSeconds(nowSec + 61, nowSec)).toBeNull();
    expect(normalizeStablecoinChartDateSeconds(nowSec + 400 * 86_400, nowSec)).toBeNull();
  });

  it("preserves each point's provider census without importing buckets from another era", () => {
    expect(normalizeStablecoinChartPoints([
      { date: 100, totalCirculatingUSD: { peggedEUR: 1_000_000, peggedJPY: 1_000_000 } },
      { date: 200, totalCirculatingUSD: { peggedEUR: 1_000_000 } },
      { date: 300, totalCirculatingUSD: { peggedEUR: 1_000_000, peggedJPY: 0 } },
    ])).toEqual([
      { date: 100, totalCirculatingUSD: { peggedEUR: 1_000_000, peggedJPY: 1_000_000 } },
      { date: 200, totalCirculatingUSD: { peggedEUR: 1_000_000 } },
      { date: 300, totalCirculatingUSD: { peggedEUR: 1_000_000, peggedJPY: 0 } },
    ]);
  });
});

describe("stablecoin-charts reconciliation", () => {
  it("excludes llama-backed charts while preserving the audited empty BRZ legacy chart", () => {
    const llamaBacked = STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.filter(
      ({ id }) => TRACKED_META_BY_ID.get(id)?.llamaId != null,
    );
    expect(llamaBacked).toEqual([{ id: "brz-transfero", pegType: "peggedREAL" }]);
    const forbidden = [
      "audm-mento", "cadm-mento", "chfm-mento", "copm-mento", "gbpm-mento", "zarm-mento",
    ];
    expect(STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.filter(({ id }) => forbidden.includes(id))).toEqual([]);
  });

  it("excludes a DefiLlama-charted asset that carries no registry llamaId", () => {
    expect(STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.map(({ id }) => id)).not.toContain("sofid-sofi");
    const dlCutoff = Date.UTC(2026, 11, 17) / 1000;
    for (const id of ["brlv-crown", "idrt-rupiah-token", "zarp-zarp", "usg-tangent", "zaru-blocktower", "cngn-compliant-naira", "audx-aussie-dollar-token", "myrc-blox"]) {
      expect(STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.find((c) => c.id === id)?.inactiveFrom, id).toBe(dlCutoff);
    }
    expect(STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.find((c) => c.id === "swanusd-swan")?.inactiveFrom).toBe(Date.UTC(2026, 11, 3) / 1000);
  });

  it("merges structural supplemental history into the base chart series", () => {
    const merged = mergeStructuralSupplementalHistoryIntoCharts(
      [
        { date: 100, totalCirculatingUSD: { peggedUSD: 100 } },
        { date: 200, totalCirculatingUSD: { peggedUSD: 110 } },
        { date: 300, totalCirculatingUSD: { peggedUSD: 120 } },
      ],
      [
        { stablecoin_id: "susds-sky", snapshot_date: 150, circulating_usd: 20 },
        { stablecoin_id: "susds-sky", snapshot_date: 250, circulating_usd: 25 },
        { stablecoin_id: "paxg-paxos", snapshot_date: 80, circulating_usd: 7 },
      ],
      [
        { id: "susds-sky", pegType: "peggedUSD" },
        { id: "paxg-paxos", pegType: "peggedGOLD" },
      ],
    );

    expect(merged).toEqual([
      { date: 100, totalCirculatingUSD: { peggedUSD: 100, peggedGOLD: 7 } },
      { date: 200, totalCirculatingUSD: { peggedUSD: 130, peggedGOLD: 7 } },
      { date: 300, totalCirculatingUSD: { peggedUSD: 145, peggedGOLD: 7 } },
    ]);
  });

  it("omits unobserved overlays before history and beyond the shared distance budget", () => {
    const date = 1_700_000_000;
    const dates = [date - 1, date, date + MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC, date + MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC + 1];
    const merged = mergeStructuralSupplementalHistoryIntoCharts(
      dates.map((date) => ({ date, totalCirculatingUSD: { peggedUSD: 100 } })),
      [{ stablecoin_id: "gold", snapshot_date: date, circulating_usd: 20 }],
      [{ id: "gold", pegType: "peggedGOLD" }],
    );
    expect(merged.map((point) => point.totalCirculatingUSD)).toEqual([
      { peggedUSD: 100 },
      { peggedUSD: 100, peggedGOLD: 20 },
      { peggedUSD: 100, peggedGOLD: 20 },
      { peggedUSD: 100 },
    ]);
  });

  it("preserves dated zero evidence and never repairs an explicitly unavailable base bucket", () => {
    expect(mergeStructuralSupplementalHistoryIntoCharts(
      [
        { date: 100, totalCirculatingUSD: { peggedUSD: 100 } },
        { date: 200, totalCirculatingUSD: { peggedUSD: 100, peggedGOLD: null } },
      ],
      [
        { stablecoin_id: "gold", snapshot_date: 200, circulating_usd: 20 },
        { stablecoin_id: "gold", snapshot_date: 100, circulating_usd: 0 },
      ],
      [{ id: "gold", pegType: "peggedGOLD" }],
    )).toEqual([
      { date: 100, totalCirculatingUSD: { peggedUSD: 100, peggedGOLD: 0 } },
      { date: 200, totalCirculatingUSD: { peggedUSD: 100, peggedGOLD: null } },
    ]);
  });

  it("preserves a provider bucket when a supplemental contributor has no admitted history", () => {
    expect(mergeStructuralSupplementalHistoryIntoCharts(
      [{ date: 100, totalCirculatingUSD: { peggedUSD: 100 } }],
      [],
      [{ id: "missing", pegType: "peggedUSD" }],
    )).toEqual([{ date: 100, totalCirculatingUSD: { peggedUSD: 100 } }]);
  });

  it("fences v1-only and v2-only supplemental overlays cleanly across the cutover timestamp", () => {
    const cutover = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC;
    const pre = cutover - 86_400;
    const post = cutover + 86_400;
    const v1Fund = ACTIVE_META_BY_ID.get("eutbl-spiko")!;
    const keptCoin = ACTIVE_META_BY_ID.get("thusd-theo")!;
    const v2OnlyCoin = ACTIVE_META_BY_ID.get("paxg-paxos")!;
    const configs = buildDateFencedSupplementalChartConfigs(
      new Set([v1Fund.id, keptCoin.id]),
      [keptCoin, v2OnlyCoin],
      new Map([[v1Fund.id, v1Fund], [keptCoin.id, keptCoin], [v2OnlyCoin.id, v2OnlyCoin]]),
      cutover,
    );
    expect(configs).toEqual([
      { id: keptCoin.id, pegType: "peggedUSD" },
      { id: v2OnlyCoin.id, pegType: "peggedGOLD", activeFrom: cutover },
      { id: v1Fund.id, pegType: "peggedEUR", inactiveFrom: cutover },
    ]);

    const merged = mergeStructuralSupplementalHistoryIntoCharts(
      [pre, cutover, post].map((date) => ({ date, totalCirculatingUSD: { peggedUSD: 100, peggedEUR: 10 } })),
      [pre, cutover, post].flatMap((snapshot_date) => [
        { stablecoin_id: v1Fund.id, snapshot_date, circulating_usd: 50 },
        { stablecoin_id: keptCoin.id, snapshot_date, circulating_usd: 20 },
        { stablecoin_id: v2OnlyCoin.id, snapshot_date, circulating_usd: 7 },
      ]),
      configs,
    );
    expect(merged).toEqual([
      { date: pre, totalCirculatingUSD: { peggedUSD: 120, peggedEUR: 60 } },
      { date: cutover, totalCirculatingUSD: { peggedUSD: 120, peggedEUR: 10, peggedGOLD: 7 } },
      { date: post, totalCirculatingUSD: { peggedUSD: 120, peggedEUR: 10, peggedGOLD: 7 } },
    ]);
    const usdcx = buildDateFencedSupplementalChartConfigs().find((c) => c.id === "usdcx-movement");
    expect(usdcx).toEqual({ id: "usdcx-movement", pegType: "peggedUSD", inactiveFrom: Date.parse("2026-11-27T00:00:00Z") / 1000 });
  });

});
