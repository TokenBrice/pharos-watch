import { describe, expect, it } from "vitest";
import { PSI_HEX_COLORS, PSI_UNKNOWN_BAND_HEX } from "../classification";
import {
  PSI_BEACON_SLIVER_FLOOR,
  buildPsiBeaconModel,
  derivePsiBeaconState,
  psiBeaconConservationResidual,
  type PsiBeaconCurrentLike,
  type PsiBeaconState,
} from "../psi-beacon";
import {
  estimatePsiBeaconLabelBox,
  layoutPsiBeacon,
  psiBeaconRadius,
  psiBeaconViewBox,
  type PsiBeaconLabelBox,
} from "../psi-beacon-geometry";
import { SCENE_DIMETRIC } from "../scene/projection";
import {
  buildPsiChartData,
  getDisplayedPsi,
  getPsiBandStreak,
  getPsiCompletedDayPoint,
  upsertPsiHistoryPoint,
} from "../psi-view-model";
import { computePsiDepegContribution } from "@shared/lib/psi-contribution";
import { getConditionBand, PSI_COMPONENT_LIMITS, PSI_CONDITION_BANDS } from "../psi-policy";

/** Live `GET /api/stability-index` current, 2026-10-12. */
const LIVE: PsiBeaconCurrentLike = {
  score: 91.9,
  band: "BEDROCK",
  avg24h: 92.1,
  avg24hBand: "BEDROCK",
  computedAt: 1791782781,
  methodologyVersion: "3.67",
  components: { severity: 0.02, breadth: 6.65, stressBreadth: 1.33, trend: -0.14 },
  inputDegradation: { openDepegNoPrice: false, openDepegsWithoutPrice: null },
};

function fresh(current: PsiBeaconCurrentLike | null): PsiBeaconState {
  return derivePsiBeaconState({ current, isFresh: true });
}

function hero(current: PsiBeaconCurrentLike) {
  return buildPsiBeaconModel(fresh(current));
}

function withComponents(
  score: number,
  band: string,
  components: NonNullable<PsiBeaconCurrentLike["components"]>,
  extra: Partial<PsiBeaconCurrentLike> = {},
): PsiBeaconCurrentLike {
  return { score, band, computedAt: 1, components, ...extra };
}

describe("derivePsiBeaconState", () => {
  it("is loading only while pending without a reading", () => {
    expect(derivePsiBeaconState({ current: null, isLoading: true, isFresh: false })).toEqual({ kind: "loading" });
    expect(derivePsiBeaconState({ current: undefined, isFresh: true, healthMessage: "Data is not yet available." }))
      .toEqual({ kind: "unavailable", reason: "Data is not yet available." });
  });

  it("treats a non-finite or out-of-range score as unavailable, never as zero (R1)", () => {
    for (const score of [Number.NaN, Number.POSITIVE_INFINITY, -1, 100.5]) {
      expect(fresh({ ...LIVE, score }).kind).toBe("unavailable");
    }
  });

  it("treats a band outside the closed vocabulary as unavailable", () => {
    const state = fresh({ ...LIVE, band: "CALM" });
    expect(state).toMatchObject({ kind: "unavailable" });
  });

  it("keeps a fresh reading current and a non-fresh one retained with its as-of (R3)", () => {
    expect(fresh(LIVE).kind).toBe("current");
    const retained = derivePsiBeaconState({
      current: LIVE,
      isFresh: false,
      healthMessage: "Data is stale.",
      asOfLabel: "Oct 12, 2:32 PM",
    });
    expect(retained).toMatchObject({ kind: "retained", reason: "Data is stale.", asOfLabel: "Oct 12, 2:32 PM" });
  });

  it("marks null and API-named components unavailable instead of zero", () => {
    const state = fresh({
      ...LIVE,
      components: { severity: 0.02, breadth: null, stressBreadth: 1.33, trend: -0.14 },
      componentsUnavailable: ["stressBreadth"],
    });
    if (state.kind !== "current") throw new Error("expected current");
    expect(state.reading.components.breadth).toBeNull();
    expect(state.reading.components.stressBreadth).toBeNull();
    expect(state.reading.unavailableComponents).toEqual(["breadth", "stressBreadth"]);
  });

  it("treats an absent legacy stressBreadth as unavailable", () => {
    const state = fresh({ ...LIVE, components: { severity: 1, breadth: 2, trend: 0 } });
    if (state.kind !== "current") throw new Error("expected current");
    expect(state.reading.unavailableComponents).toEqual(["stressBreadth"]);
  });

  it("drops an out-of-range 24h average rather than drawing it", () => {
    const state = fresh({ ...LIVE, avg24h: Number.NaN });
    if (state.kind !== "current") throw new Error("expected current");
    expect(state.reading.avg24h).toBeNull();
  });
});

describe("buildPsiBeaconModel (hero)", () => {
  it("draws the live 2026-10-12 sample exactly", () => {
    const model = hero(LIVE);
    expect(model.state).toBe("current");
    expect(model.paint).toEqual({ mode: "lit", hex: PSI_HEX_COLORS.BEDROCK });
    expect(model.beam).toEqual({ to: 91.9, dashedTip: false });
    expect(model.fog.map((bank) => [bank.key, bank.value])).toEqual([
      ["severity", 0.02],
      ["breadth", 6.65],
      ["stressBreadth", 1.33],
    ]);
    expect(model.drag?.value).toBe(-0.14);
    expect(model.drag!.to - model.drag!.from).toBeCloseTo(0.14, 10);
    expect(model.gain).toBeNull();
    expect(model.unknown).toBeNull();
    expect(model.clamp).toBeNull();
    expect(model.avgTick).toEqual({ value: 92.1, band: "BEDROCK" });
    expect(Math.abs(psiBeaconConservationResidual(model)!)).toBeLessThanOrEqual(0.05);
  });

  it("stacks fog from 100 inward: severity, breadth, stress breadth, then the drag", () => {
    const model = hero(LIVE);
    const [severity, breadth, stress] = model.fog;
    expect(severity.to).toBe(100);
    expect(breadth.to).toBeCloseTo(severity.from, 10);
    expect(stress.to).toBeCloseTo(breadth.from, 10);
    expect(model.drag!.to).toBeCloseTo(stress.from, 10);
  });

  it("floors a tiny bank to a flagged sliver without changing its exact extent (R7)", () => {
    const [severity] = hero(LIVE).fog;
    expect(severity.belowFloor).toBe(true);
    expect(severity.to - severity.from).toBeCloseTo(0.02, 10);
    expect(severity.drawTo - severity.drawFrom).toBeCloseTo(PSI_BEACON_SLIVER_FLOOR, 10);
    expect(hero(LIVE).fog[1].belowFloor).toBe(false);
  });

  it("omits zero banks but keeps them in the aria string", () => {
    const model = hero(withComponents(97, "BEDROCK", { severity: 0, breadth: 3, stressBreadth: 0, trend: 0 }));
    expect(model.fog.map((bank) => bank.key)).toEqual(["breadth"]);
    expect(model.ariaLabel).toContain("severity 0.0, breadth 3.0, stress breadth 0.0");
  });

  it("draws a positive trend as a gain at the tip overlapping the innermost fog", () => {
    const model = hero(withComponents(93.5, "BEDROCK", { severity: 1, breadth: 6, stressBreadth: 2, trend: 2.5 }));
    expect(model.gain).toMatchObject({ from: 91, to: 93.5, value: 2.5 });
    expect(model.drag).toBeNull();
    expect(model.beam!.to).toBe(93.5);
    expect(psiBeaconConservationResidual(model)).toBeCloseTo(0, 10);
  });

  it("shows the formula clamp at 100 rather than hiding it", () => {
    const model = hero(withComponents(100, "BEDROCK", { severity: 0, breadth: 1, stressBreadth: 0, trend: 3 }));
    expect(model.clamp).toEqual({ at: 100, rawScore: 102 });
    expect(model.gain).toMatchObject({ from: 99, to: 100 });
    expect(psiBeaconConservationResidual(model)).toBeCloseTo(0, 10);
    expect(model.ariaLabel).toContain("clamped at 100");
  });

  it("draws a real score of 0 as a zero-length lit beam, distinct from unavailable", () => {
    const model = hero(withComponents(0, "MELTDOWN", { severity: 68, breadth: 17, stressBreadth: 5, trend: -5 }));
    expect(model.beam).toEqual({ to: 0, dashedTip: true });
    expect(model.paint).toEqual({ mode: "lit", hex: PSI_HEX_COLORS.MELTDOWN });
    expect(model.clamp).toBeNull();
    // Capped penalties cannot reach 0 (100 − 68 − 17 − 5 − 5 = 5), so this sample is unreconciled.
    expect(model.unknown?.unreconciled).toBe(true);
  });

  it("leaves the gap unattributed with a dashed tip when one component is null (R1)", () => {
    const model = hero({ ...LIVE, components: { severity: 0.02, breadth: null, stressBreadth: 1.33, trend: -0.14 } });
    expect(model.fog.map((bank) => bank.key)).toEqual(["severity", "stressBreadth"]);
    expect(model.unknown).toMatchObject({ keys: ["breadth"], unreconciled: false, overlapsBeam: false });
    expect(model.unknown!.to - model.unknown!.from).toBeCloseTo(6.65, 1);
    expect(model.beam!.dashedTip).toBe(true);
    expect(model.ariaLabel).toContain("breadth unavailable");
    expect(Math.abs(psiBeaconConservationResidual(model)!)).toBeLessThanOrEqual(0.05);
  });

  it("keeps a known gain at the tip when a penalty is unknown", () => {
    const model = hero(withComponents(93.5, "BEDROCK", { severity: 1, breadth: null, stressBreadth: 2, trend: 2.5 }));
    expect(model.gain).toMatchObject({ from: 91, to: 93.5 });
    expect(model.unknown).toMatchObject({ from: 91, to: 97, overlapsBeam: false });
    expect(psiBeaconConservationResidual(model)).toBeCloseTo(0, 10);
  });

  it("places an unknown positive trend under the beam", () => {
    const model = hero(withComponents(95, "BEDROCK", { severity: 1, breadth: 6, stressBreadth: 1, trend: null }));
    expect(model.unknown).toMatchObject({ from: 92, to: 95, keys: ["trend"], overlapsBeam: true });
    expect(model.ariaLabel).toContain("trend unavailable");
    expect(psiBeaconConservationResidual(model)).toBeCloseTo(0, 10);
  });

  it("does not explain a score whose components do not reconcile", () => {
    const model = hero(withComponents(80, "STEADY", { severity: 1, breadth: 1, stressBreadth: 1, trend: 0 }));
    expect(model.fog).toEqual([]);
    expect(model.unknown).toMatchObject({ from: 80, to: 100, unreconciled: true });
    expect(model.ariaLabel).toContain("do not reconcile");
  });

  it("reconciles a rounding residual at the 6-cent boundary despite binary float noise", () => {
    // 100 − 15.96 − 4.15 − 2.37 − 0.18 = 77.34, published as 77.4.
    const model = hero(withComponents(77.4, "STEADY", {
      severity: 15.96, breadth: 4.15, stressBreadth: 2.37, trend: -0.18,
    }));
    expect(model.unknown).toBeNull();
    expect(model.fog.map((bank) => bank.key)).toEqual(["severity", "breadth", "stressBreadth"]);
    expect(model.ariaLabel).not.toContain("do not reconcile");
  });

  it("reconciles a scored sample whose rounded components differ by exactly six cents", () => {
    // 100 − 1.94 − 6.71 − 0.53 − 1.18 = 89.64, published as 89.7.
    const model = hero(withComponents(89.7, "STEADY", {
      severity: 1.94, breadth: 6.71, stressBreadth: 0.53, trend: -1.18,
    }));
    expect(model.unknown).toBeNull();
    expect(model.clamp).toBeNull();
    expect(model.fog).toHaveLength(3);
  });

  it("keeps rejecting a residual beyond the published rounding bound", () => {
    // 77.33 versus a published 77.4 is a 7-cent residual, not rounding.
    const model = hero(withComponents(77.4, "STEADY", {
      severity: 15.96, breadth: 4.15, stressBreadth: 2.38, trend: -0.18,
    }));
    expect(model.fog).toEqual([]);
    expect(model.unknown).toMatchObject({ from: 77.4, to: 100, unreconciled: true });
  });

  it("marks severity as a lower bound when open depegs were unpriced", () => {
    const model = hero({ ...LIVE, inputDegradation: { openDepegNoPrice: true, openDepegsWithoutPrice: 2 } });
    expect(model.fog[0].lowerBound).toEqual({ unpricedCount: 2 });
    expect(model.fog[1].lowerBound).toBeNull();
    expect(model.ariaLabel).toContain("severity 0.0 (lower bound)");
  });

  it("reads rings and zones from psi-policy (R5)", () => {
    const model = hero(LIVE);
    expect(model.rings.map((ring) => ring.value)).toEqual([20, 40, 60, 75, 90, 100]);
    expect(model.zones.map((zone) => [zone.band, zone.from, zone.to])).toEqual([
      ["MELTDOWN", 0, 20],
      ["CRISIS", 20, 40],
      ["FRACTURE", 40, 60],
      ["TREMOR", 60, 75],
      ["STEADY", 75, 90],
      ["BEDROCK", 90, 100],
    ]);
  });

});

describe("buildPsiBeaconModel states", () => {
  it("draws retained data as a neutral outline with the as-of, keeping score and band as text (R3)", () => {
    const state = derivePsiBeaconState({ current: LIVE, isFresh: false, healthMessage: "Data is stale.", asOfLabel: "Oct 12, 2:32 PM" });
    const model = buildPsiBeaconModel(state);
    expect(model.paint).toEqual({ mode: "outline", hex: PSI_UNKNOWN_BAND_HEX });
    expect(model.plate).toEqual({ score: 91.9, band: "BEDROCK" });
    expect(model.beam).not.toBeNull();
    expect(model.ariaLabel.startsWith("Retained observation as of Oct 12, 2:32 PM, not current.")).toBe(true);
  });

  it("draws no beam, no avg tick and no hue when unavailable", () => {
    const model = buildPsiBeaconModel(fresh({ ...LIVE, score: Number.NaN }));
    expect(model.beam).toBeNull();
    expect(model.avgTick).toBeNull();
    expect(model.fog).toEqual([]);
    expect(model.paint).toEqual({ mode: "dark" });
    expect(model.ariaLabel).toContain("PSI unavailable");
    expect(model.rings).toHaveLength(6);
  });

  it("draws only the skeleton while loading", () => {
    const model = buildPsiBeaconModel({ kind: "loading" });
    expect(model).toMatchObject({ state: "loading", beam: null, paint: { mode: "dark" } });
  });

});

const GEOMETRY_LIVE: PsiBeaconCurrentLike = {
  score: 91.9,
  band: "BEDROCK",
  avg24h: 92.1,
  computedAt: 1,
  components: { severity: 0.02, breadth: 6.65, stressBreadth: 1.33, trend: -0.14 },
};

function layout(current: PsiBeaconCurrentLike | null, isFresh = true) {
  return layoutPsiBeacon(buildPsiBeaconModel(derivePsiBeaconState({ current, isFresh })), SCENE_DIMETRIC);
}

describe("layoutPsiBeacon", () => {
  it("maps ruler values linearly to world radius with no floor", () => {
    const r0 = psiBeaconRadius(0);
    const r100 = psiBeaconRadius(100);
    expect(psiBeaconRadius(50)).toBeCloseTo((r0 + r100) / 2, 10);
    expect(psiBeaconRadius(-5)).toBe(r0);
    expect(psiBeaconRadius(120)).toBe(r100);
  });

  it("keeps every ring, label and the full ruler inside the fixed viewBox", () => {
    const box = psiBeaconViewBox(SCENE_DIMETRIC);
    const result = layout(GEOMETRY_LIVE);
    const points = [
      ...result.rings.map((ring) => [ring.label.x, ring.label.y]),
      ...result.zones.map((zone) => [zone.label.x, zone.label.y]),
      [result.axis.x2, result.axis.y2],
      [result.avgTick!.label.x, result.avgTick!.label.y],
    ];
    for (const [x, y] of points) {
      expect(x).toBeGreaterThanOrEqual(box.x);
      expect(x).toBeLessThanOrEqual(box.x + box.width);
      expect(y).toBeGreaterThanOrEqual(box.y);
      expect(y).toBeLessThanOrEqual(box.y + box.height);
    }
  });

  it("draws nothing data-bound when unavailable, but keeps the rings", () => {
    const result = layout({ ...GEOMETRY_LIVE, band: "UNKNOWN" });
    expect(result.beam).toBeNull();
    expect(result.fog).toEqual([]);
    expect(result.avgTick).toBeNull();
    expect(result.rings).toHaveLength(6);
  });

  it("labels a real zero score", () => {
    const result = layout({ ...GEOMETRY_LIVE, score: 0, band: "MELTDOWN" });
    expect(result.zeroLabel?.text).toBe("0");
  });

  it("keeps the lower-bound mark compact on the severity bank", () => {
    const result = layout({ ...GEOMETRY_LIVE, inputDegradation: { openDepegNoPrice: true, openDepegsWithoutPrice: 3 } });
    expect(result.fog[0].lowerBound?.text).toBe("≥");
  });

  it.each([
    [89.0, 89.0, { severity: 0.02, breadth: 9.5, stressBreadth: 1.48, trend: 0 }],
    [91.9, 92.1, GEOMETRY_LIVE.components!],
    [91.9, 96.5, GEOMETRY_LIVE.components!],
    [91.9, 99.5, GEOMETRY_LIVE.components!],
  ])(
    "flips avgTick past 75 and avoids bounding collision or right-edge clipping at score=%s avg=%s with unpriced lower bound",
    (score, avg24h, components) => {
      const box = psiBeaconViewBox(SCENE_DIMETRIC);
      const result = layout({
        ...GEOMETRY_LIVE,
        score,
        band: score >= 90 ? "BEDROCK" : "STEADY",
        avg24h,
        components,
        inputDegradation: { openDepegNoPrice: true, openDepegsWithoutPrice: 3 },
      });
      const avgLabel = result.avgTick!.label;
      const lowerBound = result.fog[0]!.lowerBound!;
      expect(avgLabel.anchor).toBe("end");

      const overlaps = (a: PsiBeaconLabelBox, b: PsiBeaconLabelBox) =>
        a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

      const avgBox = estimatePsiBeaconLabelBox(avgLabel);
      const lowerBox = estimatePsiBeaconLabelBox(lowerBound);
      expect(overlaps(avgBox, lowerBox)).toBe(false);
      for (const ring of result.rings) {
        expect(overlaps(avgBox, estimatePsiBeaconLabelBox(ring.label))).toBe(false);
      }
      for (const candidate of [avgBox, lowerBox, ...result.rings.map((ring) => estimatePsiBeaconLabelBox(ring.label))]) {
        expect(candidate.x0).toBeGreaterThanOrEqual(box.x);
        expect(candidate.x1).toBeLessThanOrEqual(box.x + box.width);
      }
    },
  );
});

describe("psi-view-model", () => {
  const computedAt = 1_772_401_200; // 2026-03-05T12:00:00Z
  // Same UTC-midnight truncation the module applies internally.
  const todayMidnight = computedAt - (computedAt % 86_400);
  const yesterday = todayMidnight - 86_400;
  const twoDaysAgo = yesterday - 86_400;

  describe("getDisplayedPsi", () => {
    it("prefers avg24h and avg24hBand when present", () => {
      expect(getDisplayedPsi({
        score: 71.2,
        band: "TREMOR",
        avg24h: 77.5,
        avg24hBand: "STEADY",
        computedAt,
      })).toEqual({ score: 77.5, band: "STEADY" });
    });

    it("falls back to current score and band", () => {
      expect(getDisplayedPsi({
        score: 71.2,
        band: "TREMOR",
        computedAt,
      })).toEqual({ score: 71.2, band: "TREMOR" });
    });
  });

  // The completed-history filter is module-internal; assert it through the two
  // exported consumers that depend on today's point being excluded.
  describe("completed-day filtering", () => {
    it("excludes synthetic or duplicated today points", () => {
      const history = [
        { date: todayMidnight, score: 80, band: "STEADY" },
        { date: yesterday, score: 76, band: "STEADY" },
        { date: twoDaysAgo, score: 74, band: "TREMOR" },
      ];

      expect(getPsiCompletedDayPoint(history, computedAt, 1)).toEqual({
        date: yesterday,
        score: 76,
        band: "STEADY",
      });
      expect(getPsiCompletedDayPoint(history, computedAt, 2)).toEqual({
        date: twoDaysAgo,
        score: 74,
        band: "TREMOR",
      });
      expect(getPsiCompletedDayPoint(history, computedAt, 3)).toBeNull();
    });
  });

  describe("getPsiBandStreak", () => {
    it("starts at today and counts consecutive completed days in the same band", () => {
      const history = [
        { date: todayMidnight, score: 78, band: "STEADY" },
        { date: yesterday, score: 77, band: "STEADY" },
        { date: twoDaysAgo, score: 76, band: "STEADY" },
      ];

      expect(getPsiBandStreak(history, computedAt, "STEADY")).toBe(3);
    });

    it("stops when the first completed day changes band", () => {
      const history = [
        { date: todayMidnight, score: 78, band: "STEADY" },
        { date: yesterday, score: 74, band: "TREMOR" },
        { date: twoDaysAgo, score: 73, band: "TREMOR" },
      ];

      expect(getPsiBandStreak(history, computedAt, "STEADY")).toBe(1);
    });
  });

  describe("upsertPsiHistoryPoint", () => {
    it("replaces an existing entry for the same day instead of duplicating it", () => {
      const history = [
        { date: todayMidnight, score: 79, band: "STEADY" },
        { date: yesterday, score: 76, band: "STEADY" },
      ];

      expect(upsertPsiHistoryPoint(history, {
        date: todayMidnight,
        score: 80,
        band: "STEADY",
      })).toEqual([
        { date: todayMidnight, score: 80, band: "STEADY" },
        { date: yesterday, score: 76, band: "STEADY" },
      ]);
    });
  });

  describe("buildPsiChartData", () => {
    it("returns historical points in chronological order with the current point appended", () => {
      const chart = buildPsiChartData(
        [
          { date: yesterday, score: 76, band: "STEADY" },
          { date: twoDaysAgo, score: 74, band: "TREMOR" },
        ],
        { computedAt, score: 78 },
      );

      expect(chart).toEqual([
        { ts: twoDaysAgo * 1000, score: 74 },
        { ts: yesterday * 1000, score: 76 },
        { ts: computedAt * 1000, score: 78 },
      ]);
    });

    it("returns an empty array when current or history is missing", () => {
      expect(buildPsiChartData(null, { computedAt, score: 78 })).toEqual([]);
      expect(buildPsiChartData([{ date: yesterday, score: 76, band: "STEADY" }], null)).toEqual([]);
    });
  describe("calendar-day resolution", () => {
    const point = (date: number, band: string) => ({ date, score: 50, band });

    it("stops a band streak at a missing calendar day instead of skipping over it", () => {
      const history = [
        point(yesterday, "crisis"),
        point(twoDaysAgo, "crisis"),
        point(todayMidnight - 4 * 86_400, "crisis"),
      ];
      expect(getPsiBandStreak(history, computedAt, "crisis")).toBe(3);
    });

    it("resolves yesterday by exact UTC date, not by row index", () => {
      const gapHistory = [point(twoDaysAgo, "crisis")];
      expect(getPsiCompletedDayPoint(gapHistory, computedAt, 1)).toBeNull();
      expect(getPsiCompletedDayPoint(gapHistory, computedAt, 2)?.date).toBe(twoDaysAgo);
    });
  });
  });
});

describe("computePsiDepegContribution", () => {
  const billion = { bps: -100, mcapUsd: 1_000_000_000, totalMcapUsd: 2_000_000_000 };

  it("uses explicit severity and breadth weights for a half-market billion-dollar depeg", () => {
    // log2(2) and sqrt(1) are both 1; half share gives severity 30 and breadth 3.
    expect(computePsiDepegContribution({ ...billion, factor: 0.5 })).toEqual({ severity: 15, breadth: 1.5, total: 16.5 });
  });

  it("retains breadth when total market cap is zero", () => {
    expect(computePsiDepegContribution({ ...billion, totalMcapUsd: 0 })).toEqual({ severity: 0, breadth: 3, total: 3 });
  });

  it("contributes nothing for zero market cap", () => {
    expect(computePsiDepegContribution({ ...billion, mcapUsd: 0 })).toEqual({ severity: 0, breadth: 0, total: 0 });
  });

  it("treats opposite signs symmetrically with an omitted factor", () => {
    expect(computePsiDepegContribution(billion)).toEqual({ severity: 30, breadth: 3, total: 33 });
    expect(computePsiDepegContribution({ ...billion, bps: 100 })).toEqual({ severity: 30, breadth: 3, total: 33 });
  });

  it("suppresses both components with an explicit zero factor", () => {
    expect(computePsiDepegContribution({ ...billion, factor: 0 })).toEqual({ severity: 0, breadth: 0, total: 0 });
  });
});

describe("PSI policy", () => {
  it.each([
    [100, "BEDROCK"], [95, "BEDROCK"], [90, "BEDROCK"], [89.9, "STEADY"], [89, "STEADY"],
    [75, "STEADY"], [74.9, "TREMOR"], [60, "TREMOR"], [59.9, "FRACTURE"],
    [40, "FRACTURE"], [39.9, "CRISIS"], [20, "CRISIS"], [19.9, "MELTDOWN"],
    [10, "MELTDOWN"], [0, "MELTDOWN"], [-0.1, "MELTDOWN"], [NaN, "MELTDOWN"],
  ] as const)("maps score %s to %s at inclusive boundaries", (score, band) => {
    expect(getConditionBand(score)).toBe(band);
  });

  it("publishes the calibrated component limits and descending band boundaries", () => {
    expect(PSI_COMPONENT_LIMITS).toEqual({ severity: 68, breadth: 17, stressBreadth: 5, trend: 5 });
    expect(PSI_CONDITION_BANDS.map(({ min }) => min)).toEqual([90, 75, 60, 40, 20, 0]);
  });
});
