import { describe, expect, it } from "vitest";
import { selectDigestRiskSignal } from "../digest-risk-summary";

describe("selectDigestRiskSignal", () => {
  it("prioritizes critical depegs over watch noise and fixes fallback impact scale", () => {
    expect(selectDigestRiskSignal({
      activeDepegCount: 2,
      topDepegs: [
        { symbol: "SMALL", bps: -9000, mcapUsd: 100_000 },
        { stablecoinId: "pmusd-raac", symbol: "PMUSD", bps: -3000, mcapUsd: 60_000_000, impactScore: 180, severityBasis: "current", peakBasis: "peer-relative" },
      ],
    })).toMatchObject({
      stablecoinId: "pmusd-raac", symbol: "PMUSD", bps: -3000, mcapUsd: 60_000_000,
      severity: "critical", severityBasis: "current", peakBasis: "peer-relative", activeCount: 2, date: null,
    });

    // Stored impactScore (billions scale: 500) must beat a smaller coin missing impactScore (fallback 10, not 10e9).
    expect(selectDigestRiskSignal({
      activeDepegCount: 2,
      topDepegs: [
        { symbol: "NO_IMPACT", bps: -100, mcapUsd: 100_000_000 },
        { symbol: "WITH_IMPACT", bps: -500, mcapUsd: 1_000_000_000, impactScore: 500 },
      ],
    })?.symbol).toBe("WITH_IMPACT");
  });

  it("aligns with risk tape on activeDepegCount=0, degraded reads, suppression, and severityBasis", () => {
    const depeg = { symbol: "PMUSD", bps: -3000, currentBps: -200, mcapUsd: 60_000_000 };
    expect(selectDigestRiskSignal({ activeDepegCount: 0, topDepegs: [depeg] })).toBeNull();
    expect(selectDigestRiskSignal({ activeDepegCount: 1, degradedSources: ["active-depegs-query"], topDepegs: [depeg] })).toBeNull();
    expect(selectDigestRiskSignal({
      activeDepegCount: 2,
      topDepegs: [
        { symbol: "SUP", bps: -4000, mcapUsd: 100_000_000, suppressReason: "chronic" },
        { symbol: "LIVE", bps: -200, mcapUsd: 80_000_000, severityBasis: "peak-fallback", currentBps: -50 },
      ],
    })).toMatchObject({ symbol: "LIVE", bps: -200, severityBasis: "peak-fallback" });
  });

  it("prioritizes critical daily entries in weekly digest archives", () => {
    expect(selectDigestRiskSignal({
      dailyDigests: [
        { date: "2026-06-18", inputData: { activeDepegCount: 1, topDepegs: [{ symbol: "SMALL", bps: -9000, mcapUsd: 100_000 }] } },
        { date: "2026-06-19", inputData: { activeDepegCount: 1, topDepegs: [{ symbol: "PMUSD", bps: -3000, mcapUsd: 60_000_000 }] } },
      ],
    })).toMatchObject({ symbol: "PMUSD", bps: -3000, mcapUsd: 60_000_000, severity: "critical", date: "2026-06-19" });
  });

  it("skips malformed or unordered archived entries on daily and weekly inputs", () => {
    expect(selectDigestRiskSignal({
      activeDepegCount: 2,
      topDepegs: [null, { symbol: "BROKEN", bps: -4000 }, { bps: -900, mcapUsd: 2e9 }, { symbol: "WELLFORMED", bps: -50, mcapUsd: 1e9 }],
    })).toMatchObject({ symbol: "WELLFORMED", bps: -50, mcapUsd: 1e9 });

    expect(selectDigestRiskSignal({
      dailyDigests: [{ date: "2026-06-19", inputData: { activeDepegCount: 1, topDepegs: [null, { symbol: "PMUSD", bps: -5284, mcapUsd: 65_000_000 }] } }],
    })).toMatchObject({ symbol: "PMUSD", bps: -5284, date: "2026-06-19" });
  });
});
