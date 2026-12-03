import { describe, expect, it } from "vitest";
import { buildRunLineModel, selectRunLineDrivers } from "@/lib/flow-run-line-model";
import { buildGaugeVerdict } from "@/lib/flow-signal-ui";
import {
  makeMintBurnCoinValuation,
  makeMintBurnFlowCoin,
  makeInactiveMintBurnFlowCoin as makeCoin,
  makeMintBurnCoinValuation as completeValuation,
} from "@/test-utils/mint-burn-fixtures";
import type { MintBurnGauge, MintBurnCoinCoverage, MintBurnHourlyBucket } from "@shared/types/mint-burn";
import { buildFlowPressureReceiptModel } from "@/lib/flow-pressure-receipt-model";

const gauge = (overrides: Partial<MintBurnGauge> = {}): MintBurnGauge => ({
  score: -5,
  band: "NEUTRAL",
  intensitySemantics: "signed-v2",
  flightToQuality: false,
  flightIntensity: 0,
  trackedCoins: 4,
  trackedMcapUsd: 200,
  ...overrides,
});

const scored = (stablecoinId: string, symbol: string, pressureShiftScore: number, gaugeWeightUsd: number | null) =>
  makeMintBurnFlowCoin({ stablecoinId, symbol, pressureShiftScore, gaugeWeightUsd });

describe("buildRunLineModel", () => {
  it("draws scored coins as weighted ticks whose pulls sum to the score, and the rest as reasoned stubs", () => {
    const coins = [
      scored("usdc-circle", "USDC", -10, 90),
      scored("usdg-global", "USDG", 80, 10),
      makeMintBurnFlowCoin({ stablecoinId: "usdt-tether", symbol: "USDT", pressureShiftScore: null, has24hActivity: false, mintCount24h: 0, burnCount24h: 0, mintVolume24hUsd: 0, burnVolume24hUsd: 0, netFlow24hUsd: 0, gaugeWeightUsd: 150 }),
      makeMintBurnFlowCoin({
        stablecoinId: "dai-makerdao",
        symbol: "DAI",
        pressureShiftScore: null,
        valuation: makeMintBurnCoinValuation({ completeness: "partial", burnCompleteness: "partial", unpricedBurnEventCount: 2 }),
        gaugeWeightUsd: 20,
      }),
      // Unpriced, but under the 7-day history floor: the producer does not count it as withheld for valuation.
      makeMintBurnFlowCoin({
        stablecoinId: "brsrv-blackrock",
        symbol: "BRSRV",
        pressureShiftScore: null,
        baselineDataDays: 3,
        valuation: makeMintBurnCoinValuation({ completeness: "partial", mintCompleteness: "partial", unpricedMintEventCount: 1 }),
        gaugeWeightUsd: 5,
      }),
      scored("pyusd-paypal", "PYUSD", -30, null),
    ];
    const model = buildRunLineModel(gauge({ score: -1, partialValuationInputs: 1, scoredMcapUsd: 100, partialValuationMcapUsd: 20 }), coins);

    expect(model.weightsPublished).toBe(true);
    expect(model.ticks.map((tick) => tick.symbol)).toEqual(["USDC", "USDG"]);
    expect(model.ticks.reduce((sum, tick) => sum + (tick.pullPoints ?? 0), 0)).toBeCloseTo(-1, 9);
    // Heaviest stub first; a scored coin without a weight is outside the gauge, never weight 0.
    expect(model.stubs.map((stub) => [stub.symbol, stub.reason])).toEqual([
      ["USDT", "no-24h-activity"],
      ["DAI", "valuation-partial"],
      ["BRSRV", "below-scoring-floor"],
      ["PYUSD", "weight-unavailable"],
    ]);
    // Weighted valuation-partial stubs are exactly the producer's withheld count.
    expect(model.stubs.filter((stub) => stub.reason === "valuation-partial" && stub.weightUsd != null)).toHaveLength(1);
    expect(model.maxWeightUsd).toBe(150);
    expect(selectRunLineDrivers(model)).toMatchObject({ down: [{ symbol: "USDC" }], up: [{ symbol: "USDG" }] });
  });

  it("keeps unknown scan activity as an unavailable stub, not a quiet coin", () => {
    const model = buildRunLineModel(gauge({ score: null, band: null }), [
      makeMintBurnFlowCoin({ has24hActivity: null, netFlow24hUsd: null, pressureShiftScore: null }),
    ]);
    expect(model.ticks).toEqual([]);
    expect(model.stubs).toMatchObject([{ symbol: "USDC", reason: "activity-unknown" }]);
    expect(model.band).toBeNull();
  });

  it("names incomplete scanning even when activity is observed and never invents pulls on an unavailable composite", () => {
    const incomplete = { complete: false, unavailableReason: "scan-coverage-incomplete" } as const;
    const model = buildRunLineModel(gauge({ score: null, band: null }), [
      makeMintBurnFlowCoin({ stablecoinId: "scanned", pressureShiftScore: 20, gaugeWeightUsd: 100 }),
      makeMintBurnFlowCoin({ stablecoinId: "unknown", has24hActivity: true, netFlow24hUsd: null,
        pressureShiftScore: null, gaugeWeightUsd: 100,
        coverage: { startBlock: 1, lastSyncedBlock: 2, lagBlocks: 0, historyStartAt: null,
          has24hWindow: false, has30dWindow: false, has90dWindow: false, status: "unknown", isPartial: true,
          windows: { window24h: incomplete, window7d: incomplete, window30d: incomplete, window90d: incomplete } } }),
    ]);
    expect(model.stubs).toMatchObject([{ id: "unknown", reason: "scan-coverage-incomplete" }]);
    expect(model.ticks[0]?.pullPoints).toBeNull();
    expect(selectRunLineDrivers(model)).toEqual({ down: [], up: [] });
  });

  it("names classification debt independently of valuation and discloses the withheld weight", () => {
    const classification = { completeness: "partial" as const, mintCompleteness: "complete" as const,
      burnCompleteness: "partial" as const, unresolvedMintEventCount: 0, unresolvedBurnEventCount: 1,
      unavailableReason: "classification-unresolved" as const };
    const coin = makeMintBurnFlowCoin({ stablecoinId: "not-held", gaugeWeightUsd: 80,
      classification: { window24h: classification, baseline: classification, netFlow7d: classification,
        netFlow30d: classification, netFlow90d: classification } });
    const model = buildRunLineModel(gauge({ partialValuationInputs: 1, partialValuationMcapUsd: 80 }), [coin]);
    expect(model.ticks).toEqual([]);
    expect(model.stubs).toMatchObject([{ reason: "classification-unresolved", weightUsd: 80 }]);
    expect(model.withheldForValuation).toBe(1);
    const unknown = { ...classification, completeness: "unknown", burnCompleteness: "unknown",
      unresolvedBurnEventCount: 0, unavailableReason: "classification-unknown" } as const;
    expect(buildRunLineModel(gauge(), [{ ...coin, has24hActivity: false, observed24hActivity: false,
      classification: { ...coin.classification!, window24h: unknown } }]).stubs)
      .toMatchObject([{ reason: "classification-unknown", weightUsd: 80 }]);
  });

  it("does not encode height or pull when the payload predates per-coin weights", () => {
    const legacy = makeMintBurnFlowCoin({ pressureShiftScore: -20 });
    delete (legacy as { gaugeWeightUsd?: number | null }).gaugeWeightUsd;
    const model = buildRunLineModel(gauge(), [legacy]);

    expect(model.weightsPublished).toBe(false);
    expect(model.ticks[0]).toMatchObject({ weightUsd: null, pullPoints: null });
    expect(model.maxWeightUsd).toBeNull();
    expect(selectRunLineDrivers(model)).toEqual({ down: [], up: [] });
  });

  it("has no band when the gauge is not rated", () => {
    expect(buildRunLineModel(gauge({ score: null, band: null }), []).band).toBeNull();
  });

  it("withholds the band, with its score interval, when withheld weight could cross an edge", () => {
    const model = buildRunLineModel(
      gauge({ score: -6, band: "NEUTRAL", partialValuationInputs: 1, scoredMcapUsd: 50, partialValuationMcapUsd: 50 }),
      [],
    );
    expect(model).toMatchObject({ band: null, bandUnsettled: true, scoreInterval: [-53, 47] });
  });
});

describe("buildGaugeVerdict", () => {
  it("states the band and the weighted drivers in at most 25 words", () => {
    const verdict = buildGaugeVerdict("CRISIS", {
      down: [{ symbol: "USDS" }, { symbol: "USDC" }],
      up: [{ symbol: "USDG" }, { symbol: "M" }],
    });
    expect(verdict).toBe(
      "Weighted pressure is at crisis levels against the 30-day norm. USDS and USDC pull it down most; USDG and M lift it most.",
    );
    expect(verdict.split(/\s+/).length).toBeLessThanOrEqual(25);
  });

  it("never claims a direction without a score", () => {
    const verdict = buildGaugeVerdict(null, { down: [], up: [] });
    expect(verdict).toBe("The Bank Run Gauge is not rated this window.");
    expect(verdict).not.toMatch(/pressure is|issuance is|history|fully valued/i);
    expect(buildGaugeVerdict("NEUTRAL", { down: [], up: [] })).toBe("Weighted pressure is in line with the 30-day norm.");
  });

  it("drops the band sentence when withheld weight leaves the band unsettled", () => {
    expect(buildGaugeVerdict("unsettled", { down: [{ symbol: "USDC" }], up: [] })).toBe("USDC pulls it down most.");
    expect(buildGaugeVerdict("unsettled", { down: [], up: [] })).not.toMatch(/neutral|stress|crisis|in line/i);
  });
});

function makeCoverage(
  overrides: Partial<MintBurnCoinCoverage> = {},
): MintBurnCoinCoverage {
  return {
    startBlock: 1, lastSyncedBlock: 10, lagBlocks: null, historyStartAt: 1_700_000_000,
    has24hWindow: true, has30dWindow: true, has90dWindow: true, isPartial: false, status: "full",
    ...overrides,
  };
}

describe("buildFlowPressureReceiptModel", () => {
  it("summarizes tracked mint, burn, net, leaders, and coverage without changing scope semantics", () => {
    const coins = [
      makeCoin({
        symbol: "USDC",
        netFlow24hUsd: 75_000_000,
        mintVolume24hUsd: 90_000_000,
        burnVolume24hUsd: 15_000_000,
        netFlow7dUsd: 120_000_000,
        coverage: makeCoverage({ status: "lagging" }),
      }),
      makeCoin({
        symbol: "DAI",
        netFlow24hUsd: -22_000_000,
        mintVolume24hUsd: 3_000_000,
        burnVolume24hUsd: 25_000_000,
        netFlow7dUsd: -35_000_000,
        coverage: makeCoverage({
          lastSyncedBlock: 9, lagBlocks: 12, has30dWindow: false, has90dWindow: false,
          isPartial: true, status: "partial-history",
        }),
      }),
      makeCoin({
        symbol: "GHO",
        netFlow24hUsd: -12_000_000,
        mintVolume24hUsd: 0,
        burnVolume24hUsd: 12_000_000,
        netFlow7dUsd: -10_000_000,
        coverage: makeCoverage({
          lastSyncedBlock: 7, lagBlocks: 300, historyStartAt: null,
          has30dWindow: false, has90dWindow: false, isPartial: true, status: "lagging",
        }),
      }),
    ];
    const weeklyHourly: MintBurnHourlyBucket[] = [
      { hourTs: 1, mintVolumeUsd: 100, burnVolumeUsd: 30, netFlowUsd: 70 },
      { hourTs: 2, mintVolumeUsd: 50, burnVolumeUsd: 10, netFlowUsd: 40 },
    ];

    const model = buildFlowPressureReceiptModel({
      coins,
      weeklyHourly,
      scopeLabel: "Configured issuance chains",
    });

    expect(model).toMatchObject({
      scopeLabel: "Configured issuance chains",
      topMint: { symbol: "USDC", valueUsd: 120_000_000 },
      topBurn: { symbol: "DAI", valueUsd: -35_000_000 },
      coverageSummary: "2 partial coins",
    });
    expect(model.coverageRows).toEqual([
      { status: "full", count: 1 },
      { status: "partial-history", count: 2 },
    ]);
    expect(model.rows.map((row) => row.label)).toEqual([
      "Printed 7d",
      "Shredded 7d",
      "Net 7d",
    ]);
    expect(model.rows.map((row) => row.valueUsd)).toEqual([150, 40, 75_000_000]);
  });

  it("prioritizes sync warnings and handles missing weekly hourly data", () => {
    const model = buildFlowPressureReceiptModel({
      coins: [makeCoin({ symbol: "USDT", netFlow24hUsd: 0 })],
      syncWarning: "Critical lane is delayed",
    });

    expect(model.coverageSummary).toBe("Lag warning active");
    expect(model.rows.find((row) => row.id === "mint-7d")?.valueUsd).toBeNull();
    expect(model.rows.find((row) => row.id === "burn-7d")?.valueUsd).toBeNull();
  });

  it("summarizes unknown coverage when chain-head metadata is unavailable", () => {
    const model = buildFlowPressureReceiptModel({
      coins: [makeCoin({
        coverage: makeCoverage({ isPartial: true, status: "unknown" }),
      })],
    });

    expect(model.coverageSummary).toBe("1 unknown coin");
    expect(model.coverageRows).toEqual([{ status: "unknown", count: 1 }]);
  });

  it.each(["upper", "lower", null] as const)("never ranks a partial net and keeps its weekly %s bound", (kind) => {
    const model = buildFlowPressureReceiptModel({
      coins: [
        makeCoin({
          symbol: "USDC", gaugeWeightUsd: 90,
          has24hActivity: true,
          netFlow24hUsd: 50,
          mintVolume24hUsd: 50,
          netFlow7dUsd: 70,
          valuation: completeValuation(),
        }),
        makeCoin({
          symbol: "DAI", gaugeWeightUsd: 10,
          has24hActivity: true,
          netFlow24hUsd: 900,
          mintVolume24hUsd: 900,
          netFlow7dUsd: null,
          valuation: completeValuation({
            completeness: "partial",
            burnCompleteness: "partial",
            unpricedBurnEventCount: 4,
          }, { netFlow7d: "partial", netFlow7dBound: kind ? { kind, valueUsd: 900 } : null }),
        }),
      ],
      weeklyHourly: [
        { hourTs: 1, mintVolumeUsd: 10, burnVolumeUsd: 0, netFlowUsd: 10, valuation: "complete" },
        { hourTs: 2, mintVolumeUsd: 5, burnVolumeUsd: 3, netFlowUsd: null, valuation: "partial" },
      ],
    });

    expect(model.topMint).toEqual({ symbol: "USDC", valueUsd: 70 });
    const byId = Object.fromEntries(model.rows.map((row) => [row.id, row]));
    expect(byId["net-7d"]).toMatchObject({ valueUsd: null, completeness: "partial" });
    expect(byId["net-7d"].bound).toEqual(kind ? { kind, valueUsd: 970 } : null);
    expect(byId["net-7d"].subtotal).toEqual(kind ? null : { valueUsd: 70, included: 1, total: 2, weightShare: 0.9, coverageUnknown: false });
    expect(byId["net-7d"].note?.toLowerCase()).toMatch(kind ? `${kind} bound` : /1 of 2 coins.*current tracked supply weight/);
    expect(byId["burn-7d"]).toMatchObject({ valueUsd: 3, completeness: "partial" });
    expect(byId["burn-7d"].note).toMatch(/lower bound/i);
    expect(byId["mint-7d"]).toMatchObject({ valueUsd: 15, completeness: "partial" });
  });

  it("keeps unknown scan-window nets unavailable and out of weekly leaders", () => {
    const model = buildFlowPressureReceiptModel({
      coins: [makeCoin({
        has24hActivity: null,
        netFlow24hUsd: null,
        netFlow7dUsd: null,
        netFlow30dUsd: null,
        netFlow90dUsd: null,
        mintVolume24hUsd: 10,
        burnVolume24hUsd: 5,
        valuation: completeValuation(),
      })],
    });
    expect(model.rows.find((row) => row.id === "net-7d")?.valueUsd).toBeNull();
    expect(model.topMint).toBeNull();
    expect(model.topBurn).toBeNull();
    expect(model.leadersUnavailable).toBe(true);
    expect(model.rows.find((row) => row.id === "net-7d")?.bound).toBeNull();
  });
  it.each([0, 100])("keeps scan completeness independent for fully valued gross subtotals (%i)", (volume) => {
    const incomplete = { complete: false, unavailableReason: "scan-coverage-incomplete" as const };
    const model = buildFlowPressureReceiptModel({
      coins: [makeCoin({
        has24hActivity: null, observed24hActivity: volume > 0,
        mintVolume24hUsd: volume, burnVolume24hUsd: 0,
        netFlow24hUsd: null, netFlow7dUsd: null,
        totalsSemantics: "observed-subtotals",
        valuation: completeValuation(),
        coverage: makeCoverage({ has24hWindow: false, windows: {
          window24h: incomplete, window7d: incomplete, window30d: incomplete, window90d: incomplete,
        } }),
      })],
      weeklyHourly: [{ hourTs: 1, mintVolumeUsd: volume, burnVolumeUsd: 0, netFlowUsd: null,
        valuation: "complete", scanCoverage: incomplete }],
    });
    for (const row of model.rows.filter((row) => row.tone === "mint" || row.tone === "burn")) {
      expect(row).toMatchObject({ completeness: "complete", scanComplete: false,
        note: "Observed subtotal, lower bound: scan coverage incomplete" });
    }
  });

  it("keeps the net row unavailable for an empty coin population", () => {
    const model = buildFlowPressureReceiptModel({ coins: [] });
    expect(model.rows.find((row) => row.id === "net-7d")).toMatchObject({
      valueUsd: null, completeness: "unknown",
    });
    expect(model.leadersUnavailable).toBe(true);
    expect(model.coverageSummary).toBe("Coverage metadata unavailable");
  });
});
