import { getReferenceSessionState } from "@shared/lib/reference-market-hours";
import { describe, expect, it, vi } from "vitest";
import {
  buildStabilityInputForDay,
  buildSupplySnapshotMap,
  type PsiSupplyRow,
  type PsiDepegEventRow,
} from "../psi-recompute";
import { CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC } from "@shared/lib/stablecoins/aggregate-universe";
import {
  buildPsiHistoricalMembership,
  buildPsiHistoricalSupplySnapshotMap,
  findNearestSupplySnapshot,
  getPsiHistoricalUniverseForDay,
  type PsiUniverseCache,
} from "../psi-history-universe";
import {
  buildPsiDayInput,
  buildPsiStabilityInput,
  psiDepegRow,
  psiSupplyPair,
  DAY,
  replayPsiDay,
} from "./psi.test-support";
import { getPublishedReferenceEvidence, readAdmittedNativeEventObservation } from "../psi-reference";
import {
  buildHistoricalDewsMap,
  computeHistoricalDewsStressBreadth,
  historicalPsiInputSnapshot,
  replayHistoricalPsiForDay,
} from "../psi-replay";
import * as stabilityIndex from "../stability-index";
import { computeStabilityIndex, getDepreciationFactor } from "../stability-index";
import type { StabilityInput } from "../stability-index";
import { getConditionBand, PSI_COMPONENT_LIMITS } from "@shared/lib/psi-policy";

it("only passes repricing from the published generation, decision session and provider", () => {
  const reopen = Date.UTC(2026, 7, 9, 21) / 1000;
  const decision = reopen + 3600;
  const observation = { pegKey: "peggedEUR", source: "openExchangeRates", cadence: "intraday",
    observedAtSec: decision, usdPerUnit: 1.1 } as const;
  const repricing = { source: observation.source, sessionOpenedAtSec: reopen,
    preCloseUsdPerUnit: 1.09, firstInSessionObservedAtSec: reopen + 60 };
  const selection = { kind: "fx", generation: "fixture-fx", observation, repricing } as const;
  const denominator = { kind: "fx", generation: "fixture-fx", observation, usdPerUnit: 1.1 };

  expect(getPublishedReferenceEvidence(selection, "other-generation", decision)).toBeUndefined();
  expect(getPublishedReferenceEvidence(selection, selection.generation, decision)).toEqual({
    ...denominator, preCloseUsdPerUnit: 1.09, firstInSessionObservedAtSec: reopen + 60,
  });
  expect(getPublishedReferenceEvidence(selection, selection.generation, decision + 7 * DAY)).toEqual(denominator);
  expect(getPublishedReferenceEvidence({
    ...selection, repricing: { ...repricing, source: "frankfurter" },
  }, selection.generation, decision)).toEqual(denominator);
});

describe("buildSupplySnapshotMap", () => {
  it("returns an empty map for empty input", () => {
    const result = buildSupplySnapshotMap([]);
    expect(result.size).toBe(0);
  });

  it("groups multiple coins independently and keeps per-coin sorting", () => {
    const rows: PsiSupplyRow[] = ([
      ["usdc-circle", 2, 220], ["usdt-tether", 3, 330], ["usdc-circle", 1, 210], ["usdt-tether", 1, 310],
    ] as const).map(([stablecoin_id, day, circulating_usd]) => ({ stablecoin_id, snapshot_date: day * DAY, circulating_usd }));

    const result = buildSupplySnapshotMap(rows);
    expect(result.get("usdc-circle")).toEqual([
      { date: 1 * DAY, mcap: 210 },
      { date: 2 * DAY, mcap: 220 },
    ]);
    expect(result.get("usdt-tether")).toEqual([
      { date: 1 * DAY, mcap: 310 },
      { date: 3 * DAY, mcap: 330 },
    ]);
  });

  it("filters rows outside the PSI universe", () => {
    const rows: PsiSupplyRow[] = [
      { stablecoin_id: "usdt-tether", snapshot_date: DAY, circulating_usd: 100 },
      { stablecoin_id: "ust-terra", snapshot_date: DAY, circulating_usd: 5 },
      { stablecoin_id: "not-a-psi-coin", snapshot_date: DAY, circulating_usd: 999 },
    ];

    const result = buildSupplySnapshotMap(rows);
    expect(result.has("usdt-tether")).toBe(true);
    expect(result.has("ust-terra")).toBe(true);
    expect(result.has("not-a-psi-coin")).toBe(false);
  });
});

describe("findNearestSupplySnapshot", () => {
  const snapshots = [
    { date: 10 * DAY, mcap: 1000 },
    { date: 20 * DAY, mcap: 2000 },
    { date: 40 * DAY, mcap: 4000 },
  ];

  it("returns exact date match", () => {
    expect(findNearestSupplySnapshot(snapshots, 20 * DAY)).toEqual({
      date: 20 * DAY,
      mcap: 2000,
    });
  });

  it("returns null when nearest snapshot is farther than 14 days", () => {
    expect(findNearestSupplySnapshot(snapshots, 55 * DAY)).toBeNull();
  });

  it("selects the earlier snapshot when a later one is closer", () => {
    expect(findNearestSupplySnapshot(snapshots, 32 * DAY)).toEqual({
      date: 20 * DAY,
      mcap: 2000,
    });
  });

  it("returns null when every snapshot is later than the day being replayed", () => {
    expect(findNearestSupplySnapshot(snapshots, 5 * DAY)).toBeNull();
  });

  it("returns null for empty/undefined snapshots", () => {
    expect(findNearestSupplySnapshot([], 10 * DAY)).toBeNull();
    expect(findNearestSupplySnapshot(undefined, 10 * DAY)).toBeNull();
  });
});

describe("buildStabilityInputForDay", () => {
  it.each([
    ["eurc-circle", "peggedEUR", 1.08],
    ["jpyc-jpyc", "peggedJPY", 0.0067],
    ["usdt-tether", "peggedUSD", 0.98],
  ])("replays %s with contemporaneous same-domain evidence", (id, pegType, price) => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const event: PsiDepegEventRow = {
      stablecoin_id: id, source: "live", peg_type: pegType,
      peg_reference: 1, started_at: day + DAY - 3600, ended_at: null,
      start_price: 0.98, peak_deviation_bps: -200,
    };
    const replay = (usdPrice: number, events = [event]) => buildStabilityInputForDay(
      day, day + 2 * DAY, events,
      buildSupplySnapshotMap([{ stablecoin_id: id, snapshot_date: day, circulating_usd: 1e9, price: usdPrice }]),
    );
    expect(replay(price).depegs).toEqual([{ bps: -200, mcapUsd: 1e9, depegAgeDays: 0 }]);
    if (pegType !== "peggedUSD") {
      expect(replay(price * 1.2).depegs).toEqual(replay(price).depegs);
      const unavailable = replay(price, [{ ...event, started_at: day }]);
      expect(unavailable.depegs).toEqual([]);
      expect(unavailable.openDepegsWithoutPrice).toBe(1);
      expect(unavailable.peakDeviationFallbackCount).toBe(0);
      expect(replay(price, [{ ...event, source: "backfill", quote_mode: "native-peg" }]).depegs)
        .toEqual(replay(price).depegs);
      expect(replay(price, [{ ...event, source: "backfill", quote_mode: null }]).openDepegsWithoutPrice).toBe(1);
    }
  });

  it("retains XAUT cap trend while admitting native momentum only for reconciled counts", () => {
    const day = Date.UTC(2026, 9, 27) / 1000;
    const id = "xaut-tether";
    const row = (date: number, count: number, source: string) => ({
      stablecoin_id: id, snapshot_date: date, circulating_usd: count * 3000, circulating_native: count,
      supply_provenance: JSON.stringify({ supplySource: source, supplyObservedAt: date, supplyChainGuard: null }),
    });
    const replay = (priorSource: string) => buildStabilityInputForDay(day, day + DAY - 1, [], buildSupplySnapshotMap([
      row(day - 7 * DAY, 1e6, priorSource), row(day, 900_000, "onchain-circulating-supply"),
    ]));
    expect(replay("coingecko").mcap7dChangePct).toBe(-10);
    expect(replay("coingecko").nativeQuantityMomentum).toBeUndefined();
    expect(replay("onchain-circulating-supply").nativeQuantityMomentum).toEqual({ [id]: -10 });
  });

  it("handles no active depegs", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const result = buildPsiStabilityInput(day, psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 1000, priorMcap: 900 }), [], day + 2 * DAY);

    expect(result.depegCount).toBe(0);
    expect(result.depegs).toEqual([]);
    expect(result.totalMcapUsd).toBe(1000);
    expect(result.mcap7dChangePct).toBeCloseTo(11.1111111111);
  });

  it("withholds an archived native AxCNH price with no offshore trade lineage", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const id = "axcnh-anchorx";
    const event = {
      stablecoin_id: id, source: "live", peg_type: "peggedCNH", quote_mode: "native-peg" as const,
      peg_reference: 1, started_at: day + DAY - 3600, ended_at: null,
      start_price: 0.97, peak_deviation_bps: -300,
    };
    expect(readAdmittedNativeEventObservation(event, day + DAY, true)).toBeNull();
    const result = buildStabilityInputForDay(day, day + 2 * DAY, [event],
      buildSupplySnapshotMap([{ stablecoin_id: id, snapshot_date: day, circulating_usd: 1e9 }]));
    expect(result.openDepegsWithoutPrice).toBe(1);
    expect(result.depegs).toEqual([]);
  });

  it("uses the worst absolute bps for active coin depegs", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const result = buildPsiStabilityInput(day, psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 2_000_000, priorMcap: 1_500_000, currentPrice: 0.975 }), [
      psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: -4 * DAY, endedOffsetSec: null, peakDeviationBps: 120 }),
      psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: -2 * DAY, endedOffsetSec: null, peakDeviationBps: -250 }),
    ]);

    expect(result.depegCount).toBe(1);
    expect(result.depegs).toEqual([
      {
        bps: -250,
        mcapUsd: 2_000_000,
        depegAgeDays: 4,
      },
    ]);
    expect(result.historicalPriceCoverageCount).toBe(1);
    expect(result.peakDeviationFallbackCount).toBe(0);
  });

  it.each(["timed onset", "untimed daily estimate"])("uses the stored USD reference with %s evidence", (basis) => {
    const day = Date.UTC(2026, 2, 31) / 1000;
    const onset = 1_774_982_034;
    const price = 0.985874;
    const timed = basis === "timed onset";
    const id = "pmusd-precious-metals";
    const event: PsiDepegEventRow = {
      stablecoin_id: id, peg_type: "peggedUSD", peg_reference: 0.9991379105131056,
      started_at: timed ? onset : day - DAY, ended_at: timed ? 1_774_989_239 : null,
      start_price: timed ? price : undefined, peak_deviation_bps: -133,
    };
    const supply = buildSupplySnapshotMap([
      { stablecoin_id: id, snapshot_date: day, circulating_usd: 2e6, price: timed ? null : price },
    ]);
    const replay = buildStabilityInputForDay(day, day + DAY, [event], supply, undefined, undefined, timed ? [onset] : []);
    expect(replay.depegs[0]?.bps).toBe(-133);
  });

  it.each([
    ["2026-11-13", 21, -200], ["2026-11-14", 21, -200],
    ["2026-11-15", 22, -200], ["2026-11-15", 23.75, -200],
    ["2026-11-16", 1, -200], ["2026-11-16", 21, -100],
  ])("pairs gold at the quote clock and carries through reopening on %s at %s UTC", (date, hour, bps) => {
    const day = Date.parse(date) / 1000;
    const friday = Date.parse("2026-11-13") / 1000;
    const monday = Date.parse("2026-11-16") / 1000;
    const event: PsiDepegEventRow = {
      stablecoin_id: "xaut-tether", started_at: friday - DAY, ended_at: null,
      peg_type: "peggedGOLD", peg_reference: 4_500, peak_deviation_bps: -500, quote_mode: "usd",
    };
    const supply = buildSupplySnapshotMap([
      [friday, 20, 3_920], [friday + DAY, 20, 3_800], [monday - DAY, 23.5, 3_000], [monday, 20, 4_158],
    ].map(([date, observedHour, price]) => ({
      stablecoin_id: event.stablecoin_id, snapshot_date: date!, price,
      circulating_usd: 1e9, price_observed_at: date! + observedHour! * 3600,
    })));
    const result = buildStabilityInputForDay(day, day + DAY, [event], supply, undefined, {
      referenceAt(currency, at) {
        expect(currency).toBe("GOLD");
        const observedAtSec = at >= monday - DAY && at < monday ? friday + 20 * 3600 : at - 60;
        const usdPerUnit = at >= monday ? 4_200 : 4_000;
        const session = getReferenceSessionState("metal", observedAtSec);
        return { usdPerUnit, observedAtSec, source: "gold-api.com", kind: "fallback",
          observation: { pegKey: "peggedGOLD", usdPerUnit, observedAtSec, source: "gold-api.com", cadence: "intraday",
            ...(session.open ? { repricing: { source: "gold-api.com", sessionOpenedAtSec: session.sessionOpenedAtSec,
              preCloseUsdPerUnit: 3_990 } } : {}) },
        };
      },
    }, [day + hour * 3600]);
    expect(result.depegs[0]?.bps).toBeCloseTo(bps);
    expect(buildStabilityInputForDay(day, day + DAY, [event], supply).openDepegsWithoutPrice).toBe(1);
  });

  it("replays a live bullion USD quote without a quote-mode row when dated benchmark evidence exists", () => {
    const day = Date.UTC(2026, 9, 30) / 1000;
    const startedAt = day + 14 * 3600;
    const event: PsiDepegEventRow = {
      stablecoin_id: "xaut-tether", started_at: startedAt, ended_at: null, source: "live",
      peg_type: "peggedGOLD", peg_reference: 3_905.57, start_price: 3_968.1082, peak_deviation_bps: 160,
    };
    const supply = buildSupplySnapshotMap([
      { stablecoin_id: event.stablecoin_id, snapshot_date: day, circulating_usd: 1e9 },
    ]);
    const session = getReferenceSessionState("metal", startedAt);
    const source = "gold-api.com" as const;
    const observation = { pegKey: "peggedGOLD" as const, usdPerUnit: event.peg_reference,
      observedAtSec: startedAt - 60, source, cadence: "intraday" as const,
      ...(session.open ? { repricing: { source, sessionOpenedAtSec: session.sessionOpenedAtSec,
        preCloseUsdPerUnit: 3_900 } } : {}) };
    const replay = (row: PsiDepegEventRow, withReference = true) => buildStabilityInputForDay(
      day, day + DAY, [row], supply, undefined,
      withReference ? { referenceAt: () => ({ ...observation, kind: "fallback", observation }) } : undefined,
      [startedAt + 60],
    );
    const explicit = replay({ ...event, quote_mode: "usd" });
    expect(explicit.depegs[0]?.bps).toBeCloseTo(160.13);
    expect(replay(event).depegs).toEqual(explicit.depegs);
    expect(replay(event, false).openDepegsWithoutPrice).toBe(1);
    expect(replay({ ...event, quote_mode: "foreign" }).openDepegsWithoutPrice).toBe(1);
  });

  it("includes resolved depegs that are still active on the target day", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const result = buildPsiStabilityInput(day, psiSupplyPair({ stablecoinId: "usdc-circle", day, currentMcap: 500_000, priorMcap: 500_000, currentPrice: 1.018 }), [psiDepegRow({ stablecoinId: "usdc-circle", day, startedOffsetSec: -DAY, endedOffsetSec: DAY + 60, peakDeviationBps: 180 })]);

    expect(result.depegCount).toBe(1);
    expect(result.depegs[0]).toEqual({
      bps: 180,
      mcapUsd: 500_000,
      depegAgeDays: 1,
    });
    expect(result.historicalPriceCoverageCount).toBe(1);
    expect(result.peakDeviationFallbackCount).toBe(0);
  });

  it("counts depegs that start later during the target UTC day", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const result = buildPsiStabilityInput(day, psiSupplyPair({ stablecoinId: "usdc-circle", day, currentMcap: 500_000, priorMcap: 500_000 }), [{ ...psiDepegRow({ stablecoinId: "usdc-circle", day, startedOffsetSec: 12 * 3600, endedOffsetSec: 18 * 3600, peakDeviationBps: -250 }), start_price: 0.982 }]);

    expect(result.depegCount).toBe(1);
    expect(result.depegs[0]).toEqual({
      bps: -180,
      mcapUsd: 500_000,
      depegAgeDays: 0,
    });
  });

  it("maps legacy PSI depeg ids onto canonical historical supply snapshots", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const result = buildPsiStabilityInput(day, psiSupplyPair({ stablecoinId: "ust-terra", day, currentMcap: 18_000_000_000, priorMcap: 17_500_000_000 }), [{ ...psiDepegRow({ stablecoinId: "ust-terra-classic", day, startedOffsetSec: 0, endedOffsetSec: null, peakDeviationBps: -9900 }), start_price: 0.01 }]);

    expect(result.depegCount).toBe(1);
    expect(result.depegs).toEqual([
      {
        bps: -9900,
        mcapUsd: 18_000_000_000,
        depegAgeDays: 0,
      },
    ]);
  });

  it.each([[10, -135], [25, -140]])("only uses onset-day observations by the replay cutoff, mark at hour %s", (hour, bps) => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const rows = [{ stablecoin_id: "usdt-tether", snapshot_date: day, circulating_usd: 2e6, price: 0.9865, price_observed_at: day + hour * 3600 }];
    const event = { ...psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: 6 * 3600, endedOffsetSec: null, peakDeviationBps: -9900 }), start_price: 0.986 };
    const replay = buildPsiStabilityInput(day, rows, [event]);
    expect(replay.depegs[0]?.bps).toBe(bps);
    expect(replay.peakDeviationFallbackCount).toBe(0);
    const unpriced = buildPsiStabilityInput(day, [{ ...rows[0]!, price_observed_at: null }], [{ ...event, start_price: undefined }]);
    expect(unpriced.openDepegsWithoutPrice).toBe(1);
  });

  it.each(["usr-resolv", "gyen-gyen"])("uses %s weights and coverage before freeze", (id) => {
    const march = Date.UTC(2026, 2, 25) / 1000;
    const august = Date.UTC(2026, 7, 6) / 1000;
    const pair = (day: number) => psiSupplyPair({ stablecoinId: id, day, currentMcap: 2e6, priorMcap: 1e6, currentPrice: 0.98 });
    const before = buildPsiStabilityInput(march, pair(march));
    const after = buildPsiStabilityInput(august, pair(august));
    expect(before).toMatchObject({ totalMcapUsd: 2e6, coveredUniverseCount: 1, mcap7dChangePct: 100 });
    expect(after).toMatchObject({ totalMcapUsd: 0, coveredUniverseCount: 0, mcap7dChangePct: null });
  });

  it("includes multi-day events with sub-threshold daily prices (matching live cron behavior)", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const result = buildPsiStabilityInput(day, psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 2_000_000, priorMcap: 1_500_000, currentPrice: 0.993, priorPrice: 1 }), [psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: -3 * DAY, endedOffsetSec: null, peakDeviationBps: -1200 })]);

    // Multi-day active events contribute with their daily price deviation
    // regardless of threshold, matching the live cron which includes all
    // active depegs without threshold filtering.
    expect(result.depegCount).toBe(1);
    expect(result.depegs).toEqual([
      {
        bps: -70,
        mcapUsd: 2_000_000,
        depegAgeDays: 3,
      },
    ]);
    expect(result.historicalPriceCoverageCount).toBe(1);
    expect(result.peakDeviationFallbackCount).toBe(0);
  });

  it("reports unavailable trend rather than flat growth without a paired prior denominator", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const result = buildPsiStabilityInput(day, [{ stablecoin_id: "usdt-tether", snapshot_date: day, circulating_usd: 1000 }]);
    expect(result.totalMcapUsd).toBe(1000);
    expect(result.mcap7dChangePct).toBeNull();
    expect(result.trendUnavailableIds).toContain("usdt-tether");
  });

  it.each([[14, 0], [14, 1], [14, 2], [13, 0], [20, 0]])("pairs trend identities independently of current supply (%s / %s)", (date, age) => {
    const day = Date.UTC(2026, 10, date) / 1000;
    const input = buildPsiStabilityInput(day, [
      ...psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 2e9, priorMcap: 2e9 }),
      { stablecoin_id: "usdc-circle", snapshot_date: day, circulating_usd: 10e9 },
      // Available at the prior target but outside the current 14-day as-of window.
      { stablecoin_id: "dai-makerdao", snapshot_date: day - 21 * DAY, circulating_usd: 3e9 },
      ...psiSupplyPair({ stablecoinId: "usds-sky", day, currentMcap: 0, priorMcap: 0 }),
      ...psiSupplyPair({ stablecoinId: "gho-aave", day: day - age * DAY, currentMcap: age === 2 ? 699e6 : 268e6, priorMcap: 699e6 }),
    ]);
    expect(input.totalMcapUsd).toBe(12e9 + (age === 2 ? 699e6 : 268e6));
    expect(input.mcap7dChangePct).toBe(0);
    expect(input.trendUnavailableIds).toContain("usdc-circle");
    expect(input.trendUnavailableIds).toContain("dai-makerdao");
    expect(input.trendUnavailableIds).not.toContain("usds-sky");
    expect(input.trendUnavailableIds).toContain("gho-aave");
  });

  it("holds a measured zero paired prior denominator instead of inventing a trend", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const input = buildPsiStabilityInput(day, psiSupplyPair({
      stablecoinId: "usdt-tether", day, currentMcap: 1e9, priorMcap: 0,
    }));
    expect(input.mcap7dChangePct).toBeNull();
    expect(input.trendUnavailableIds).not.toContain("usdt-tether");
  });

  it("reports PSI-universe coverage metadata", () => {
    const day = 1_746_384_000; // 2025-05-09T00:00:00Z
    const input = buildPsiStabilityInput(day, [
      { stablecoin_id: "usdt-tether", snapshot_date: day, circulating_usd: 100_000_000 },
      { stablecoin_id: "ust-terra", snapshot_date: day, circulating_usd: 5_000_000 },
      { stablecoin_id: "not-a-psi-coin", snapshot_date: day, circulating_usd: 999_000_000 },
    ], [], day);

    expect(input.totalMcapUsd).toBe(105_000_000);
    expect(input.eligibleUniverseCount).toBeGreaterThan(input.coveredUniverseCount);
    expect(input.coveredUniverseCount).toBe(2);
    expect(input.historicalAssetCoverageCount).toBe(1);
  });

  it("uses PSI-bounded market cap for depeg denominators", () => {
    const day = 1_746_384_000; // 2025-05-09T00:00:00Z
    const input = buildPsiStabilityInput(day, [
      { stablecoin_id: "usdt-tether", snapshot_date: day, circulating_usd: 100_000_000, price: 0.988 },
      { stablecoin_id: "not-a-psi-coin", snapshot_date: day, circulating_usd: 900_000_000 },
    ], [psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: -DAY, endedOffsetSec: null, peakDeviationBps: -120 })], day + DAY);

    expect(input.totalMcapUsd).toBe(100_000_000);
    expect(input.depegs).toEqual([
      { bps: -120, mcapUsd: 100_000_000, depegAgeDays: 1 },
    ]);
  });

  it("produces identical output with and without a universe cache and memoizes by day", () => {
    const day = Date.UTC(2026, 7, 6) / 1000;
    const { now, supplyByCoin } = buildPsiDayInput({ day, now: day + 2 * DAY, supplyRows: psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 1000, priorMcap: 900 }) });

    const uncached = buildStabilityInputForDay(day, now, [], supplyByCoin);

    const cache: PsiUniverseCache = new Map();
    const cached = buildStabilityInputForDay(day, now, [], supplyByCoin, cache);

    expect(cached).toEqual(uncached);
    // The current day and the 7-day-ago day are both memoized after one call.
    expect(cache.has(day)).toBe(true);
    expect(cache.has(day - 7 * DAY)).toBe(true);

    // A second day reuses the prior day's universe (day-7d of the next call may
    // hit an already-cached entry); the cache only ever grows by distinct days.
    const sizeAfterFirst = cache.size;
    buildStabilityInputForDay(day + 7 * DAY, now, [], supplyByCoin, cache);
    // day+7d and (day+7d)-7d===day; day already cached, so only +1 new entry.
    expect(cache.size).toBe(sizeAfterFirst + 1);
  });

  it("fences PSI replay universe across the v2 cutover without rewriting pre-cutover membership", () => {
    const cutover = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC;
    const membership = buildPsiHistoricalMembership({
      coins: [
        { id: "usdt-tether", launchDate: "2015-02-25" },
        { id: "buidl-blackrock", launchDate: "2024-03-20", status: "active" },
        { id: "fpi-frax", launchDate: "2022-03-29", status: "frozen", frozenAt: "2026-06-28" },
        { id: "apxusd-apyx", launchDate: "2025-01-01", status: "active" },
        { id: "bib01-backed", launchDate: "2023-08-01", status: "frozen", frozenAt: "2026-03-25" },
      ],
      v1ActiveIds: new Set(["usdt-tether", "buidl-blackrock", "fpi-frax"]),
      v1NonActiveIds: new Set(["bib01-backed"]),
      currentCoreIds: new Set(["usdt-tether", "apxusd-apyx", "fpi-frax"]),
      currentCorePsiEligibleIds: new Set(["usdt-tether", "apxusd-apyx"]),
      cutoverSec: cutover,
    });
    const supply = buildPsiHistoricalSupplySnapshotMap([
      { stablecoin_id: "usdt-tether", snapshot_date: cutover - DAY, circulating_usd: 100e9 },
      { stablecoin_id: "buidl-blackrock", snapshot_date: cutover - DAY, circulating_usd: 2e9 },
      { stablecoin_id: "fpi-frax", snapshot_date: cutover - DAY, circulating_usd: 7e6 },
      { stablecoin_id: "apxusd-apyx", snapshot_date: cutover - DAY, circulating_usd: 0.5e9 },
      { stablecoin_id: "usdt-tether", snapshot_date: cutover, circulating_usd: 100e9 },
      { stablecoin_id: "buidl-blackrock", snapshot_date: cutover, circulating_usd: 2e9 },
      { stablecoin_id: "fpi-frax", snapshot_date: cutover, circulating_usd: 7e6 },
      { stablecoin_id: "apxusd-apyx", snapshot_date: cutover, circulating_usd: 0.5e9 },
      { stablecoin_id: "bib01-backed", snapshot_date: Date.UTC(2026, 2, 1) / 1000, circulating_usd: 0.1e9 },
    ], membership);

    // fpi-frax was active at the v1 snapshot commit, so its backdated frozenAt (2026-06-28)
    // must not remove it from pre-cutover PSI history; it leaves at the cutover.
    const before = getPsiHistoricalUniverseForDay(supply, cutover - DAY, undefined, membership);
    expect([...before.eligibleIds].sort()).toEqual(["buidl-blackrock", "fpi-frax", "usdt-tether"]);
    expect(before.totalMcapUsd).toBe(102.007e9);

    const atCutover = getPsiHistoricalUniverseForDay(supply, cutover, undefined, membership);
    expect([...atCutover.eligibleIds].sort()).toEqual(["apxusd-apyx", "usdt-tether"]);
    expect(atCutover.totalMcapUsd).toBe(100.5e9);

    const beforeFrozen = getPsiHistoricalUniverseForDay(supply, Date.UTC(2026, 2, 1) / 1000, undefined, membership);
    expect(beforeFrozen.eligibleIds.has("bib01-backed")).toBe(true);
    expect(beforeFrozen.mcapById.get("bib01-backed")).toBe(0.1e9);

    const live = buildPsiHistoricalMembership();
    expect(live.get("usdcx-movement")?.windows).toEqual([{ from: -Infinity, until: Date.UTC(2026, 10, 27) / 1000 }]);
    expect(live.get("benji-franklin-templeton")?.windows).toEqual([{ from: Date.UTC(2021, 3, 6) / 1000, until: Date.UTC(2026, 9, 30) / 1000 }]);
    expect(live.get("jpydf-deltaforesight")?.windows).toEqual([{ from: Date.UTC(2026, 10, 27) / 1000, until: Infinity }]);
    for (const [id, until] of [
      ["wtgxx-wisdomtree", Date.UTC(2026, 9, 30) / 1000], ["tbill-openeden", Date.UTC(2026, 9, 30) / 1000],
      ["jltxx-jpmorgan", Date.UTC(2026, 9, 3) / 1000], ["cetes-etherfuse", Date.UTC(2026, 10, 10) / 1000],
    ] as const) expect(live.get(id)?.windows[0]?.until).toBe(until);
  });
});

describe("psi-replay", () => {
  it("distinguishes missing DEWS archive from an observed all-CALM day", () => {
    const day = 1_746_384_000;
    const supplyRows = psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 100e9, priorMcap: 100e9 });
    const missing = replayPsiDay(day, "3.0", supplyRows);
    expect(missing.result).toBeNull();
    expect(missing.unavailableReason).toBe("dews-archive-unavailable");
    expect(missing.input.dewsStressBreadth).toBeUndefined();
    expect(missing.input.dewsArchiveRowCount).toBe(0);
    expect(missing.input.dewsArchiveSnapshotDate).toBeNull();

    const calm = replayPsiDay(day, "3.0", supplyRows, [], buildHistoricalDewsMap([
      { stablecoin_id: "usdt-tether", snapshot_date: day, band: "CALM" },
    ]));
    expect(calm.unavailableReason).toBeNull();
    expect(calm.result?.components.stressBreadth).toBe(0);
    expect(calm.input.dewsStressBreadth).toBe(0);
    expect(calm.input.dewsArchiveRowCount).toBe(1);
    expect(calm.input.dewsArchiveSnapshotDate).toBe(day);
  });

  it("holds replay when prior-week trend evidence is absent even for pre-v3 days", () => {
    const day = 1_746_384_000;
    const replay = replayPsiDay(day, "2.1", [
      { stablecoin_id: "usdt-tether", snapshot_date: day, circulating_usd: 100e9 },
    ]);
    expect(replay.result).toBeNull();
    expect(replay.unavailableReason).toBe("trend-inputs-unavailable");
    expect(replay.input.mcap7dChangePct).toBeNull();
  });

  it("withholds the day and its partial samples if scoring refuses a slice", () => {
    const day = 1_746_384_000;
    const supply = psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 100e9, priorMcap: 100e9 });
    const score = stabilityIndex.computeStabilityIndex;
    const scorer = vi.spyOn(stabilityIndex, "computeStabilityIndex").mockImplementationOnce(score).mockReturnValueOnce(null);
    try {
      const replay = replayHistoricalPsiForDay({
        day, now: day + DAY, methodologyVersion: "2.1", supplyByCoin: buildSupplySnapshotMap(supply),
        depegEvents: [], sampleSlots: [day + 1, day + 2],
      });
      expect(scorer).toHaveBeenCalledTimes(2);
      expect(replay).toMatchObject({ result: null, unavailableReason: "insufficient-market-cap" });
      expect(replay.sampleScores).toBeUndefined();
    } finally {
      scorer.mockRestore();
    }
  });

  it("computes historical DEWS stress breadth from daily stress history", () => {
    const day = 1_746_384_000;
    const supplyByCoin = buildSupplySnapshotMap([
      { stablecoin_id: "usdt-tether", snapshot_date: day, circulating_usd: 100_000_000_000 },
      { stablecoin_id: "usdc-circle", snapshot_date: day, circulating_usd: 64_000_000_000 },
    ]);
    const dewsByDay = buildHistoricalDewsMap([
      { stablecoin_id: "usdt-tether", snapshot_date: day, band: "WARNING" },
      { stablecoin_id: "usdc-circle", snapshot_date: day, band: "CALM" },
    ]);

    const stressBreadth = computeHistoricalDewsStressBreadth(day, supplyByCoin, dewsByDay);
    expect(stressBreadth).toBeCloseTo(15, 4);
  });

  it("replays v2.x without stress breadth but v3.x with stress breadth", () => {
    const day = 1_746_384_000;
    const supplyRows = [
      ...psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 100_000_000_000, priorMcap: 100_000_000_000, currentPrice: 0.99 }),
      ...psiSupplyPair({ stablecoinId: "usdc-circle", day, currentMcap: 64_000_000_000, priorMcap: 64_000_000_000 }),
    ];
    const depegEvents = [psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: -DAY, endedOffsetSec: null, peakDeviationBps: -100 })];
    const dewsByDay = buildHistoricalDewsMap([
      { stablecoin_id: "usdt-tether", snapshot_date: day, band: "WARNING" },
      { stablecoin_id: "usdc-circle", snapshot_date: day, band: "ALERT" },
    ]);

    const v21 = replayPsiDay(day, "2.1", supplyRows, depegEvents, dewsByDay);
    const v30 = replayPsiDay(day, "3.0", supplyRows, depegEvents, dewsByDay);

    expect(v21.input.dewsStressBreadth).toBeUndefined();
    expect(v30.input.dewsStressBreadth).toBe(12);
    expect(v21.result?.score).toBeGreaterThan(v30.result?.score ?? -Infinity);
    expect((v21.result?.score ?? 0) - (v30.result?.score ?? 0)).toBe(5);
  });

  it("keeps crisis-like replay sensitivity when adding bounded stress breadth", () => {
    const day = 1_746_384_000;
    const replay = replayPsiDay(day, "3.0", [
      ...psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 145_000_000_000, priorMcap: 145_000_000_000, currentPrice: 0.97 }),
      ...psiSupplyPair({ stablecoinId: "usdc-circle", day, currentMcap: 60_000_000_000, priorMcap: 60_000_000_000 }),
    ], [psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: -DAY, endedOffsetSec: null, peakDeviationBps: -300 })], buildHistoricalDewsMap([
        { stablecoin_id: "usdt-tether", snapshot_date: day, band: "WARNING" },
        { stablecoin_id: "usdc-circle", snapshot_date: day, band: "ALERT" },
      ]));

    expect(replay.result?.band).toBe("MELTDOWN");
    expect(replay.result?.score).toBeLessThan(20);
  });

  it("keeps SVB-like historical price shocks as sharp replay drawdowns", () => {
    const day = 1_678_579_200; // 2023-03-11
    const replay = replayPsiDay(day, "3.2", [
      ...psiSupplyPair({ stablecoinId: "usdc-circle", day, currentMcap: 43_000_000_000, priorMcap: 43_500_000_000, currentPrice: 0.88, priorPrice: 1 }),
      ...psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 73_000_000_000, priorMcap: 72_000_000_000, currentPrice: 1.001, priorPrice: 1 }),
    ], [psiDepegRow({ stablecoinId: "usdc-circle", day, startedOffsetSec: -DAY, endedOffsetSec: null, peakDeviationBps: -1200 })], buildHistoricalDewsMap([
        { stablecoin_id: "usdc-circle", snapshot_date: day, band: "WARNING" },
      ]));

    expect(replay.input.depegs).toEqual([
      { bps: -1200, mcapUsd: 43_000_000_000, depegAgeDays: 1 },
    ]);
    expect(replay.result?.band).toBe("MELTDOWN");
    expect(replay.result?.score).toBeLessThan(20);
  });

  it.each([undefined, [0, 3600, 23 * 3600]])("weights an hour of admitted overlap using slots %j", (offsets) => {
    const day = Date.UTC(2026, 10, 15) / 1000;
    const reopen = day + 23 * 3600;
    const supply = psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 1e9, priorMcap: 1e9 });
    const event = {
      ...psiDepegRow({ stablecoinId: "usdt-tether", day, startedOffsetSec: 23 * 3600, endedOffsetSec: null, peakDeviationBps: -200 }),
      start_price: 0.98, admittedCoverage: [{ fromSec: reopen, toSec: day + DAY }],
    };
    const replay = replayHistoricalPsiForDay({
      day, now: day + DAY, methodologyVersion: "2.1", depegEvents: [event],
      supplyByCoin: buildSupplySnapshotMap(supply), sampleSlots: offsets?.map((offset) => day + offset),
    });
    expect(replay.result?.components.breadth).toBe(offsets ? 1 : 0.13);
  });

  it.each([0.995, undefined])("ignores a 20:00 quote at the sole 02:00 slot with onset price %s", (startPrice) => {
    const day = Date.UTC(2026, 10, 16) / 1000;
    const event = { ...psiDepegRow({
      stablecoinId: "usdt-tether", day, startedOffsetSec: 3600, endedOffsetSec: null, peakDeviationBps: -120,
    }), start_price: startPrice };
    const run = (price: number) => {
      const supply = psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 1e9, priorMcap: 1e9 });
      return replayHistoricalPsiForDay({
        day, now: day + DAY, methodologyVersion: "2.1", depegEvents: [event], sampleSlots: [day + 7200],
        supplyByCoin: buildSupplySnapshotMap(supply.map((row) => ({ ...row, price, price_observed_at: row.snapshot_date + 20 * 3600 }))),
      });
    };
    const early = run(0.985);
    expect(early.result).toEqual(run(0.999).result);
    expect(early.input.priceBasis).toBe("sample-as-of");
    if (startPrice == null) {
      expect(early.result).toBeNull();
      expect(early.unavailableReason).toBe("open-depeg-inputs-unavailable");
    } else {
      expect(early.input.depegs[0]?.bps).toBe(-50);
      expect(early.result?.components.severity).toBe(30);
    }
  });

  it("replays legacy UST depeg rows against the canonical shadow asset", () => {
    const day = 1_652_140_800; // 2022-05-10
    const replay = replayPsiDay(day, "1.0", [
      ...psiSupplyPair({ stablecoinId: "ust-terra", day, currentMcap: 15_682_326_993, priorMcap: 18_700_360_530, currentPrice: 0.01 }),
      ...psiSupplyPair({ stablecoinId: "usdt-tether", day, currentMcap: 82_000_000_000, priorMcap: 81_500_000_000, currentPrice: 1, priorPrice: 1 }),
    ], [psiDepegRow({ stablecoinId: "ust-terra-classic", day, startedOffsetSec: -28_700, endedOffsetSec: null, peakDeviationBps: -9900 })]);

    expect(replay.input.depegs).toEqual([
      { bps: -9900, mcapUsd: 15_682_326_993, depegAgeDays: expect.any(Number) },
    ]);
    expect(replay.result?.band).toBe("MELTDOWN");
    expect(replay.result?.score).toBeLessThan(20);
  });

  it("stamps pre-cutover replays as core-stablecoins-v1 and post-cutover replays as core-stablecoins-v2", () => {
    const cutover = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC;
    const pre = replayPsiDay(cutover - DAY, "2.1", psiSupplyPair({
      stablecoinId: "usdt-tether", day: cutover - DAY, currentMcap: 100e9, priorMcap: 100e9,
    }));
    const post = replayPsiDay(cutover, "2.1", psiSupplyPair({
      stablecoinId: "usdt-tether", day: cutover, currentMcap: 100e9, priorMcap: 100e9,
    }));
    expect(historicalPsiInputSnapshot(pre, "3.70").aggregateUniverse).toBe("core-stablecoins-v1");
    expect(historicalPsiInputSnapshot(post, "3.71").aggregateUniverse).toBe("core-stablecoins-v2");
  });
});

type Scenario = {
  label: string;
  input: Parameters<typeof computeStabilityIndex>[0];
  expectedBand: string;
  maxScoreExclusive?: number;
};

const SCENARIOS: Scenario[] = [
  {
    label: "Tether Scare",
    input: {
      depegs: [{ bps: -450, mcapUsd: 2.8e9 }],
      totalMcapUsd: 3.0e9,
      mcap7dChangePct: -3.5,
      dewsStressBreadth: 3,
    },
    expectedBand: "CRISIS",
    maxScoreExclusive: 25,
  },
  {
    label: "Quadriga Flight To Quality",
    input: {
      depegs: [
        { bps: 625, mcapUsd: 250e6 },
        { bps: -4000, mcapUsd: 80e6 },
      ],
      totalMcapUsd: 1.5e9,
      mcap7dChangePct: -4,
      dewsStressBreadth: 2.5,
    },
    expectedBand: "FRACTURE",
    maxScoreExclusive: 60,
  },
  {
    label: "IRON Finance",
    input: {
      depegs: [{ bps: -7500, mcapUsd: 800e6 }],
      totalMcapUsd: 12e9,
      mcap7dChangePct: -3.5,
      dewsStressBreadth: 2,
    },
    expectedBand: "CRISIS",
    maxScoreExclusive: 25,
  },
  {
    label: "Fed Crash",
    input: {
      depegs: [
        { bps: -450, mcapUsd: 4e9 },
        { bps: 350, mcapUsd: 2.2e9 },
      ],
      totalMcapUsd: 180e9,
      mcap7dChangePct: -4.2,
      dewsStressBreadth: 5,
    },
    expectedBand: "TREMOR",
    maxScoreExclusive: 65,
  },
  {
    label: "UST Collapse",
    input: {
      depegs: [{ bps: -9900, mcapUsd: 18e9 }],
      totalMcapUsd: 190e9,
      mcap7dChangePct: -5,
      dewsStressBreadth: 4.5,
    },
    expectedBand: "MELTDOWN",
    maxScoreExclusive: 20,
  },
  {
    label: "SVB Weekend",
    input: {
      depegs: [{ bps: -1200, mcapUsd: 43e9 }],
      totalMcapUsd: 135e9,
      mcap7dChangePct: -1.8,
      dewsStressBreadth: 2.2,
    },
    expectedBand: "MELTDOWN",
    maxScoreExclusive: 20,
  },
];

describe("psi benchmark scenarios", () => {
  it.each(SCENARIOS)("$label remains a sharp PSI deterioration", ({ input, expectedBand, maxScoreExclusive }) => {
    const result = computeStabilityIndex(input);

    expect(result).not.toBeNull();
    expect(result?.band).toBe(expectedBand);
    if (maxScoreExclusive != null) {
      expect(result?.score ?? Infinity).toBeLessThan(maxScoreExclusive);
    }
  });

  it("keeps broad multi-asset stress worse than an isolated wobble", () => {
    const isolated = computeStabilityIndex({
      depegs: [{ bps: -80, mcapUsd: 3e9 }],
      totalMcapUsd: 180e9,
      mcap7dChangePct: -0.5,
    });
    const broad = computeStabilityIndex({
      depegs: [
        { bps: -80, mcapUsd: 3e9 },
        { bps: -120, mcapUsd: 2e9 },
        { bps: -150, mcapUsd: 1.5e9 },
      ],
      totalMcapUsd: 180e9,
      mcap7dChangePct: -0.5,
      dewsStressBreadth: 4,
    });

    expect(isolated).not.toBeNull();
    expect(broad).not.toBeNull();
    expect((broad?.score ?? 100)).toBeLessThan(isolated?.score ?? 0);
  });
});

/** Build a StabilityInput with sensible defaults, overridable per-test. */
function baseInput(overrides: Partial<StabilityInput> = {}): StabilityInput {
  return {
    depegs: [],
    totalMcapUsd: 200e9,
    mcap7dChangePct: 0,
    ...overrides,
  };
}

function computeIndex(input: StabilityInput) {
  const result = computeStabilityIndex(input);
  expect(result).not.toBeNull();
  return result!;
}

describe("getDepreciationFactor", () => {
  it("returns 1.0 during the grace period (0–30 days)", () => {
    expect(getDepreciationFactor(0)).toBe(1.0);
    expect(getDepreciationFactor(15)).toBe(1.0);
    expect(getDepreciationFactor(30)).toBe(1.0);
  });

  it("starts decaying after 30 days", () => {
    const factor = getDepreciationFactor(31);
    expect(factor).toBeLessThan(1.0);
    // 1.0 - (31 - 30) / 120 = 1.0 - 1/120 ≈ 0.9917
    expect(factor).toBeCloseTo(1.0 - 1 / 120, 4);
  });

  it("floors at 0.25 for very old depegs (>150 days)", () => {
    expect(getDepreciationFactor(150)).toBe(0.25);
    expect(getDepreciationFactor(365)).toBe(0.25);
    expect(getDepreciationFactor(1000)).toBe(0.25);
  });

});

describe("computeStabilityIndex", () => {
  it("uses canonical component ceilings and the shared band lookup when saturated", () => {
    const result = computeIndex(baseInput({
      depegs: [{ bps: 10_000, mcapUsd: 200e9 }],
      dewsStressBreadth: 100,
      mcap7dChangePct: 100,
    }));
    expect(result.components).toEqual(PSI_COMPONENT_LIMITS);
    expect(result.band).toBe(getConditionBand(result.score));
  });

  it("returns 100 BEDROCK when no depegs and neutral trend", () => {
    const result = computeIndex(baseInput());
    expect(result.score).toBe(100);
    expect(result.band).toBe("BEDROCK");
    expect(result.components.severity).toBe(0);
    expect(result.components.breadth).toBe(0);
    expect(result.components.stressBreadth).toBe(0);
    expect(result.components.trend).toBe(0);
  });

  it("gets a trend boost from positive 7d mcap change", () => {
    const result = computeIndex(baseInput({ mcap7dChangePct: 3 }));
    // 100 - 0 - 0 - 0 + 3 = 103, clamped to 100
    expect(result.score).toBe(100);
    expect(result.components.trend).toBe(3);
  });

  it("gets a trend penalty from negative 7d mcap change", () => {
    const result = computeIndex(baseInput({ mcap7dChangePct: -4 }));
    // 100 - 0 - 0 - 0 + (-4) = 96
    expect(result.score).toBe(96);
    expect(result.components.trend).toBe(-4);
    expect(result.band).toBe("BEDROCK");
  });

  it("clamps trend at +5", () => {
    const result = computeIndex(baseInput({ mcap7dChangePct: 20 }));
    expect(result.components.trend).toBe(5);
  });

  it("clamps trend at -5", () => {
    const result = computeIndex(baseInput({ mcap7dChangePct: -15 }));
    expect(result.components.trend).toBe(-5);
  });

  it("treats NaN mcap7dChangePct as 0", () => {
    const result = computeIndex(baseInput({ mcap7dChangePct: NaN }));
    expect(result.components.trend).toBe(0);
  });

  describe("severity", () => {
    it("computes severity for a single depeg", () => {
      // A $10B coin in a $200B market depegging 100bps
      // share = 10e9 / 200e9 = 0.05
      // amplifier = log2(1 + 10e9 / 1e9) = log2(11) ≈ 3.459
      // factor = 1.0 (age = 0)
      // severity = (100 / 100) * 0.05 * 3.459 * 60 * 1.0 ≈ 10.38
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 10e9 }],
        }),
      );
      expect(result.components.severity).toBeCloseTo(10.38, 0);
      expect(result.score).toBeCloseTo(100 - 10.38 - result.components.breadth, 0);
    });

    it("treats negative bps (premium) same as positive (uses abs)", () => {
      const depeg = computeIndex(
        baseInput({ depegs: [{ bps: -200, mcapUsd: 5e9 }] }),
      );
      const premium = computeIndex(
        baseInput({ depegs: [{ bps: 200, mcapUsd: 5e9 }] }),
      );
      expect(depeg.components.severity).toBe(premium.components.severity);
    });

    it("caps severity at 68", () => {
      // Massive depeg: USDT-sized coin depegging 500bps
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 500, mcapUsd: 145e9 }],
          totalMcapUsd: 200e9,
        }),
      );
      expect(result.components.severity).toBe(68);
    });

    it("severity scales with mcap share", () => {
      const large = computeIndex(
        baseInput({ depegs: [{ bps: 100, mcapUsd: 50e9 }] }),
      );
      const small = computeIndex(
        baseInput({ depegs: [{ bps: 100, mcapUsd: 1e9 }] }),
      );
      expect(large.components.severity).toBeGreaterThan(
        small.components.severity,
      );
    });

    it("severity scales with log2 amplifier", () => {
      const mega = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 100e9 }],
          totalMcapUsd: 1000e9,
        }),
      );
      const mid = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 1e9 }],
          totalMcapUsd: 10e9,
        }),
      );
      // Same 10% share, but mega has log2(101) ≈ 6.66 vs log2(2) = 1.0
      expect(mega.components.severity).toBeGreaterThan(
        mid.components.severity,
      );
    });

    it("severity is reduced by depreciation factor for old depegs", () => {
      const fresh = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 10e9, depegAgeDays: 0 }],
        }),
      );
      const old = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 10e9, depegAgeDays: 90 }],
        }),
      );
      // At 90 days, factor = 0.5, so old severity should be ~half fresh severity
      expect(old.components.severity).toBeCloseTo(
        fresh.components.severity * 0.5,
        1,
      );
    });

    it("returns null when totalMcapUsd is zero", () => {
      const result = computeStabilityIndex(
        baseInput({
          depegs: [{ bps: 200, mcapUsd: 5e9 }],
          totalMcapUsd: 0,
        }),
      );
      expect(result).toBeNull();
    });

    it("accumulates severity across multiple depegs", () => {
      const single = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 10e9 }],
        }),
      );
      const double = computeIndex(
        baseInput({
          depegs: [
            { bps: 100, mcapUsd: 10e9 },
            { bps: 100, mcapUsd: 10e9 },
          ],
        }),
      );
      // Two identical depegs should double severity (if not capped)
      expect(double.components.severity).toBeCloseTo(
        single.components.severity * 2,
        1,
      );
    });
  });

  describe("breadth", () => {
    it("computes breadth from sqrt(mcap/$1B)", () => {
      // $4B coin: sqrt(4e9 / 1e9) * 3 = sqrt(4) * 3 = 2 * 3 = 6
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 50, mcapUsd: 4e9 }],
        }),
      );
      expect(result.components.breadth).toBeCloseTo(6, 1);
    });

    it("caps breadth at 17", () => {
      // Multiple massive coins: each contributes sqrt(100) * 3 = 30
      const result = computeIndex(
        baseInput({
          depegs: [
            { bps: 50, mcapUsd: 100e9 },
            { bps: 50, mcapUsd: 100e9 },
          ],
        }),
      );
      expect(result.components.breadth).toBe(17);
    });

    it("micro-cap coins contribute minimal breadth", () => {
      // $50M coin: sqrt(0.05) * 3 ≈ 0.67
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 50e6 }],
        }),
      );
      expect(result.components.breadth).toBeCloseTo(0.67, 1);
    });

    it("breadth is reduced by depreciation for old depegs", () => {
      const fresh = computeIndex(
        baseInput({
          depegs: [{ bps: 50, mcapUsd: 4e9, depegAgeDays: 0 }],
        }),
      );
      const old = computeIndex(
        baseInput({
          depegs: [{ bps: 50, mcapUsd: 4e9, depegAgeDays: 90 }],
        }),
      );
      // At 90 days, factor = 0.5
      expect(old.components.breadth).toBeCloseTo(
        fresh.components.breadth * 0.5,
        1,
      );
    });

  });

  describe("stressBreadth", () => {
    it("passes through values <= 5", () => {
      const result = computeIndex(
        baseInput({ dewsStressBreadth: 3.5 }),
      );
      expect(result.components.stressBreadth).toBe(3.5);
      // 100 - 0 - 0 - 3.5 + 0 = 96.5
      expect(result.score).toBe(96.5);
    });

    it("caps at 5", () => {
      const result = computeIndex(
        baseInput({ dewsStressBreadth: 10 }),
      );
      expect(result.components.stressBreadth).toBe(5);
    });
  });

  describe("band assignment", () => {
    it("drops score significantly for USDT 10bps wobble", () => {
      // USDT ($145B) at 10bps in $200B market:
      // severity ≈ 31.28 (share=0.725, amplifier≈7.18, K=60), breadth=17 (cap)
      // score ≈ 100 - 31.28 - 17 + 0.26 = 52 → FRACTURE
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 10, mcapUsd: 145e9 }],
          totalMcapUsd: 200e9,
          mcap7dChangePct: 0.26,
        }),
      );
      expect(result.band).toBe("FRACTURE");
      expect(result.score).toBe(52);
    });

    it("drops to MELTDOWN for USDT 30bps wobble", () => {
      // USDT at 30bps: severity hits cap (68), breadth=17 (cap)
      // score ≈ 100 - 68 - 17 + 0.26 = 15.3 → MELTDOWN
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 30, mcapUsd: 145e9 }],
          totalMcapUsd: 200e9,
          mcap7dChangePct: 0.26,
        }),
      );
      expect(result.band).toBe("MELTDOWN");
      expect(result.score).toBe(15.3);
    });

    it("assigns MELTDOWN for USDT 50bps + USDC 20bps + market drop", () => {
      // Calibration example: USDT 50bps + USDC 20bps - 3% mcap → ~12.0 MELTDOWN
      const result = computeIndex(
        baseInput({
          depegs: [
            { bps: 50, mcapUsd: 145e9 },
            { bps: 20, mcapUsd: 60e9 },
          ],
          totalMcapUsd: 200e9,
          mcap7dChangePct: -3,
        }),
      );
      expect(result.band).toBe("MELTDOWN");
      expect(result.score).toBeLessThan(20);
    });
  });

  // Calibration examples from docs

  describe("calibration examples (from docs)", () => {
    it("12 micro-coin depegs barely move the score", () => {
      // 12 × $50M coins at 100bps in $200B market:
      // severity ≈ 0.01 (tiny share, small amplifier), breadth ≈ 8.05
      // score ≈ 100 - 0.01 - 8.05 + 0.26 = 92.2 → BEDROCK
      const depegs = Array.from({ length: 12 }, () => ({
        bps: 100,
        mcapUsd: 50e6,
      }));
      const result = computeIndex(
        baseInput({
          depegs,
          totalMcapUsd: 200e9,
          mcap7dChangePct: 0.26,
        }),
      );
      expect(result.band).toBe("BEDROCK");
      expect(result.score).toBe(92.2);
    });
  });

  describe("edge cases", () => {
    it("handles depeg with zero bps", () => {
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 0, mcapUsd: 10e9 }],
        }),
      );
      expect(result.components.severity).toBe(0);
      // Breadth still counts (coin is in the depegs list)
      expect(result.components.breadth).toBeGreaterThan(0);
    });

    it("handles depeg with zero mcapUsd", () => {
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 200, mcapUsd: 0 }],
        }),
      );
      // share = 0, amplifier = log2(1) = 0, sqrt(0) = 0
      expect(result.components.severity).toBe(0);
      expect(result.components.breadth).toBe(0);
    });

    it("defaults depegAgeDays to 0 (full impact) when not provided", () => {
      const withAge = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 10e9, depegAgeDays: 0 }],
        }),
      );
      const withoutAge = computeIndex(
        baseInput({
          depegs: [{ bps: 100, mcapUsd: 10e9 }],
        }),
      );
      expect(withAge.components.severity).toBe(withoutAge.components.severity);
      expect(withAge.components.breadth).toBe(withoutAge.components.breadth);
    });

    it("result components are rounded to 2 decimal places", () => {
      const result = computeIndex(
        baseInput({
          depegs: [{ bps: 77, mcapUsd: 3.3e9 }],
          mcap7dChangePct: 1.111,
        }),
      );
      for (const key of ["severity", "breadth", "stressBreadth", "trend"] as const) {
        const decimals =
          result.components[key].toString().split(".")[1]?.length ?? 0;
        expect(decimals).toBeLessThanOrEqual(2);
      }
    });
  });

});
