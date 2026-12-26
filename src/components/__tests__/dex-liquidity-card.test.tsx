// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DexLiquidityCard } from "@/components/liquidity/dex-liquidity-card";
import { ExitCapacityTrend, PoolSourceLabel, TvlTrendChart } from "@/components/liquidity/dex-liquidity-card-parts";
import { makeDexLiquidityData } from "@/test/fixtures/dex-liquidity";
import type { DexExitRouteObservation } from "@shared/types/exit-route";
import type { DexLiquidityPool } from "@shared/types/dex-liquidity";
import type { DexLiquidityHistoryPoint } from "@shared/types/dex-liquidity-history";
import { summarizeDexVolumeWindow, type DexPoolVolumeObservationInput } from "@shared/lib/dex-volume-availability";
import { formatCurrency, formatUsdPriceAdaptive } from "@shared/lib/format";

const noDirectMarket = "No observed direct DEX market for this token in the current pipeline.";
const expectText = (...labels: (string | RegExp)[]) => { for (const label of labels) expect(screen.getByText(label)).toBeTruthy(); };
const marketBreakdown = (c: HTMLElement) => {
  const d = Array.from(c.querySelectorAll("details")).find((n) => n.textContent?.includes("Full market breakdown"));
  if (!d) throw new Error("Full market breakdown disclosure not found");
  return d;
};
const toggleMarketBreakdown = (c: HTMLElement, open = true) => {
  const d = marketBreakdown(c); d.open = open; fireEvent(d, new Event("toggle", { bubbles: false }));
};

const { useDexLiquidityMock, useDexLiquidityHistoryMock, chartReadyMock, areaChartMock, areaMock, tooltipMock, xAxisMock, referenceLineMock } = vi.hoisted(() => ({
  useDexLiquidityMock: vi.fn(), useDexLiquidityHistoryMock: vi.fn(), chartReadyMock: vi.fn(),
  areaChartMock: vi.fn(), areaMock: vi.fn(), tooltipMock: vi.fn(), xAxisMock: vi.fn(), referenceLineMock: vi.fn(),
}));

vi.mock("@/hooks/api-hooks", () => ({ useDexLiquidityCoin: useDexLiquidityMock, useDexLiquidityHistory: useDexLiquidityHistoryMock }));
vi.mock("@/hooks/use-chart-container-ready", () => ({ useChartContainerReady: chartReadyMock }));
vi.mock("recharts", () => ({
  AreaChart: (p: { data: unknown[]; children: ReactNode }) => { areaChartMock(p); return <div>{p.children}</div>; },
  Area: (p: unknown) => { areaMock(p); return null; }, Tooltip: (p: unknown) => { tooltipMock(p); return null; },
  ReferenceLine: (p: unknown) => { referenceLineMock(p); return null; }, XAxis: (p: unknown) => { xAxisMock(p); return null; },
  YAxis: () => null, CartesianGrid: () => null,
}));
vi.mock("@/components/methodology-hint", () => {
  const id = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return { MethodologyLabel: id, MethodologyHint: id, MethodologyTriggerButton: id };
});

const makePool = (i = 0): DexLiquidityPool => ({
  project: i === 0 ? "curve" : `venue-${i}`, chain: i % 2 === 0 ? "ethereum" : "arbitrum",
  tvlUsd: 1e6 - i * 1e4, symbol: `POOL${i}`, volumeUsd1d: 25_000, poolType: "amm",
});
const mkPt = (o: Partial<DexLiquidityHistoryPoint> = {}): DexLiquidityHistoryPoint => ({
  tvl: 0, volume24h: 0, score: null, date: 1_775_692_800, coverageClass: "unobserved", coverageConfidence: 0,
  liquidityEvidenceClass: "unobserved", hasMeasuredLiquidityEvidence: false, trendworthy: false, methodologyVersion: "5.3", ...o,
});
const measured = (tvl: number, date = 1_775_692_800) => mkPt({ tvl, date, coverageClass: "primary", liquidityEvidenceClass: "measured", hasMeasuredLiquidityEvidence: true });
const mockHistory = (data: DexLiquidityHistoryPoint[]) => useDexLiquidityHistoryMock.mockReturnValue({ data, isLoading: false });

it("shows changes at a fixed sell size for external payouts and keeps missing and zero baselines distinct", () => {
  const route = {
    routeId: "external", routeFamily: "dex-amm", requestedNotionalUsd: 1e6, executableUsd: 3231.89,
    maxCostBps: 200, settlementHorizonSec: 300, evidenceKind: "reserve-based-amm-simulation",
    completionRatio: 0.003232, observedAt: 1_795_857_263, freshnessSeconds: 100, scoreEligible: true,
    confidence: "high", commonModeKeys: [], scope: { kind: "chain-contract", chain: "ethereum", contractOrPoolId: "pool", protocol: "curve" },
    output: { kind: "tracked-stablecoin", trackedAssetIds: ["frxusd-frax"], assetKeys: ["ethereum:frxusd"] },
  } satisfies DexExitRouteObservation;
  const liq = makeDexLiquidityData({ exitRouteObservations: [route, { ...route, routeId: "wrapped", output: { ...route.output, trackedAssetIds: ["strusd-tori"] } }] });
  const renderTrend = (baselineUsd?: number) => <ExitCapacityTrend stablecoinId="trusd-tori" liq={{ ...liq,
    weeklyExitRouteBaselines: baselineUsd == null ? [] : [{ routeId: "external", observedAt: 1_795_266_731, executableUsd: baselineUsd }],
  }} />;
  const view = render(renderTrend(186_813.88));
  expectText(/-98.3% over 7d/, /^frxusd$/i);
  expect(screen.queryByText(/^strusd$/i)).toBeNull();
  view.rerender(renderTrend()); expectText(/7d comparison unavailable/);
  view.rerender(renderTrend(0)); expectText(/7d percentage unavailable/);
});

describe("PoolSourceLabel", () => {
  it.each([[1, null, "from 1 DEX price source"], [2, [{ protocol: "curve" }], "from 2 Curve price sources"]] as const)(
    "labels %s observations as price sources rather than pools", (count, sources, expected) => {
      render(<PoolSourceLabel count={count} tvl={null} priceSources={sources ? [...sources] : null} />);
      expectText(expected);
    });
});

describe("TvlTrendChart", () => {
  const chartData = () => areaChartMock.mock.calls[0][0].data;
  const chartTvl = () => chartData().map((p: { tvl: number | null }) => p.tvl);
  const day = (n: number) => 1_796_083_200 + n * 86_400;
  const renderHistory = (data: DexLiquidityHistoryPoint[]) => { mockHistory(data); render(<TvlTrendChart stablecoinId="usdc-circle" />); };

  beforeEach(() => {
    for (const m of [useDexLiquidityHistoryMock, areaChartMock, areaMock, tooltipMock, xAxisMock, referenceLineMock]) m.mockReset();
    chartReadyMock.mockReturnValue({ ref: vi.fn(), ready: true, width: 400, height: 128 });
  });

  it("renders mixed observed history with an unavailable gap instead of a zero liquidity collapse", () => {
    renderHistory([measured(1_000), mkPt({ date: 1_775_779_200 }), mkPt({ date: 1_775_865_600, tvl: 1_200, coverageClass: "mixed", liquidityEvidenceClass: "partial_measured", hasMeasuredLiquidityEvidence: true })]);
    expect(screen.getByRole("figure", { name: "TVL trend chart" })).toBeTruthy();
    expect(chartTvl()).toEqual([1_000, null, 1_200]);
    expect(chartData()[1]).toMatchObject({ coverageClass: "unobserved", liquidityEvidenceClass: "unobserved" });
    expect(areaMock.mock.calls[0][0].connectNulls).toBe(false);
    expect(xAxisMock.mock.calls[0][0]).toMatchObject({ dataKey: "timestamp", type: "number", domain: ["dataMin", "dataMax"] });
    expect(referenceLineMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/Dashed lines mark methodology changes/)).toBeNull();
  });

  it("clusters <3d methodology transitions, draws dashed markers, and lists them for screen readers", () => {
    renderHistory([[0, 1_000, "7.64"], [1, 1_050, "7.65"], [2, 1_060, "7.66"], [3, 1_100, "7.67"], [4, 1_100, ""], [6, 900, "7.68"]].map(([n, tvl, methodologyVersion]) =>
      ({ ...measured(tvl as number, day(n as number)), methodologyVersion: methodologyVersion as string })));
    expect(referenceLineMock.mock.calls.map((c) => c[0].x)).toEqual([day(3) * 1000, day(6) * 1000]);
    expect(referenceLineMock.mock.calls[0][0]).toMatchObject({ strokeDasharray: "4 4" });
    expect(referenceLineMock.mock.calls[0][0].label).toBeUndefined();
    expectText("Dashed lines mark methodology changes; levels on either side may not be comparable.");
    const srList = screen.getByRole("list", { name: "Methodology version changes" });
    expect(srList.className).toContain("sr-only");
    expect(Array.from(srList.children, (li) => li.textContent)).toEqual(["Dec 2–Dec 4: methodology changed from v7.64 to v7.65–v7.67", "Dec 7: methodology changed from v7.67 to v7.68"]);
  });

  it("explains a withheld day on hover in real Recharts", async () => {
    vi.doUnmock("recharts"); vi.resetModules();
    const { TvlTrendChart: RealChart } = await import("@/components/liquidity/dex-liquidity-card-parts");
    mockHistory([
      { ...measured(1_000, day(0)), methodologyVersion: "7.68" },
      { ...measured(1_000, day(1)), tvl: null, unavailableReason: "reviewed-valuation-fault", reviewedDisposition: { disposition: "quarantine", cause: "valuation-fault", reason: "Zero-volume pool fault." } },
      { ...measured(2_000, day(2)), reviewedDisposition: { disposition: "annotate", cause: "collection-gap", reason: "Provider outage day." } },
    ]);
    const wrapper = render(<RealChart stablecoinId="usdc-circle" />).container.querySelector(".recharts-wrapper")!;
    // The plot spans x = 60 to 396.
    for (const [clientX, ...lines] of [
      [70, "Dec 1", formatCurrency(1_000), "Methodology v7.68"],
      [228, "Dec 2", "Value withheld (reviewed valuation fault)", "Quarantined: Zero-volume pool fault."],
      [386, "Dec 3", formatCurrency(2_000), "Reviewed note: Provider outage day."],
    ] as const) {
      fireEvent.mouseMove(wrapper, { clientX, clientY: 60 });
      await waitFor(() => { for (const line of lines) expect(wrapper.querySelector(".recharts-tooltip-wrapper")!.textContent).toContain(line); });
    }
  });

  it("keeps weak observed TVL visible and does not turn unknown evidence into measured history", () => {
    renderHistory([mkPt({ tvl: 100, coverageClass: "fallback", liquidityEvidenceClass: "observed_unmeasured" }), mkPt({ tvl: 200, date: 1_775_779_200, coverageClass: "legacy", liquidityEvidenceClass: "observed_unmeasured" })]);
    expect(chartTvl()).toEqual([100, 200]);
    areaChartMock.mockClear();
    renderHistory([mkPt({ tvl: 100, coverageClass: "primary", liquidityEvidenceClass: "measured" }), mkPt({ date: 1_775_779_200, coverageClass: null, liquidityEvidenceClass: null }), mkPt({ tvl: 900, date: 1_775_865_600, coverageClass: null, liquidityEvidenceClass: null }), mkPt({ tvl: null, date: 1_775_952_000, coverageClass: "primary", liquidityEvidenceClass: "measured" })]);
    expect(chartTvl()).toEqual([100, null, null, null]);
  });
});

const mockCoin = (o: Parameters<typeof makeDexLiquidityData>[0], id = "usdc-circle") => useDexLiquidityMock.mockReturnValue({ data: { [id]: makeDexLiquidityData(o) }, isLoading: false });
const renderCoin = (id = "usdc-circle") => render(<DexLiquidityCard stablecoinId={id} />);
const renderBreakdown = (id?: string) => { const { container } = renderCoin(id); toggleMarketBreakdown(container); return container; };

describe("DexLiquidityCard", () => {
  beforeEach(() => {
    useDexLiquidityMock.mockReset(); useDexLiquidityHistoryMock.mockReset(); mockHistory([]);
    chartReadyMock.mockReturnValue({ ref: vi.fn(), ready: false, width: 0, height: 0 });
  });
  const renderHhi = (concentrationHhi: number | null) => { mockCoin({ concentrationHhi, poolCount: 1, totalTvlUsd: 1e5 }); return renderBreakdown(); };

  it.each([NaN, Infinity, -Infinity, null, -0.01, 1.01])("renders invalid HHI %s as unscored", (hhi) => {
    const c = renderHhi(hhi); expectText("Crowding not scored"); expect(c.textContent).not.toMatch(/Concentration: (Low|Medium|High)/);
  });
  it.each([[0, "Low", "0%"], [0.18, "Medium", "18%"], [0.35, "High", "35%"]] as const)("preserves rated concentration %s", (hhi, label, pct) => {
    renderHhi(hhi); expect(screen.getByText(label).parentElement?.textContent).toBe(`Concentration: ${label}(${pct})`);
  });
  it.each([0.0000553, 0.0000499])("renders sub-cent DEX-implied price %s with adaptive precision", (dexPriceUsd) => {
    mockCoin({ poolCount: 1, totalTvlUsd: 1e6, liquidityScore: 76, dexPriceUsd, dexDeviationBps: 0 }); renderBreakdown();
    expect(screen.getByText("DEX-implied price").parentElement!.querySelector("span.text-lg")!.textContent).toBe(`$${formatUsdPriceAdaptive(dexPriceUsd)}`);
  });

  it("labels directional balance, handles invalid coverage, query errors, paused pools, null 7d volume, and unobserved history", () => {
    mockCoin({ totalTvlUsd: 5_147_040.81, balanceMeasuredTvlUsd: 1_882_952.77, weightedBalanceRatio: 0.9917, liquidityScore: 62, poolCount: 6, liquidityEvidenceClass: "observed_unmeasured", coverageClass: "mixed" }, "trusd-tori");
    renderBreakdown("trusd-tori");
    const bal = screen.getByText("Directional balance of measured pools").parentElement!.parentElement!.textContent;
    expect(bal).toContain("99%"); expect(bal).toContain("Measured balances cover $1.883M of $5.147M retained TVL (36.6%)");
  });

  it.each([0, 100_000])("renders invalid coverage as unavailable even with TVL %s", (totalTvlUsd) => {
    mockCoin({ totalTvlUsd, poolCount: 0, coverageClass: null, coverageConfidence: null, liquidityEvidenceClass: null, liquidityScore: null, unavailableReason: "invalid-coverage-evidence" });
    renderCoin();
    expectText("Unavailable coverage", "DEX coverage evidence is unavailable (invalid-coverage-evidence).");
    expect(screen.queryByText(noDirectMarket)).toBeNull();
  });

  it("renders query failure, paused/withheld effective depth, unavailable 7d volume, and unobserved history", () => {
    useDexLiquidityMock.mockReturnValue({ data: undefined, isLoading: false, error: new Error("liquidity failed"), dataUpdatedAt: 0, refetch: vi.fn() });
    const view = renderCoin();
    expect(screen.getByRole("alert").textContent).toContain("DEX liquidity data is temporarily unavailable");

    mockCoin({ poolCount: 3, effectiveTvlUsd: 1e5, totalTvlUsd: 1e6, effectiveDepth: { coverage: "partial", amountUsd: 1e5, pausedPoolCount: 1, unknownPoolCount: 1 },
      topPools: [{ ...makePool(), project: "fluid", extra: { fluidSwapStatus: { status: "paused", reason: "fluid-swaps-paused", checkedAtSec: 1_775_822_400, maxAgeSec: 3600, poolAddress: "0x97f32e5091d0e6aee24beb398e6592ae111dee9c" } } }] });
    view.rerender(<DexLiquidityCard stablecoinId="usdc-circle" />);
    expectText(`≥ ${formatCurrency(1e5)}`, "Effective depth excludes 1 paused pool.", "Swap availability unverified for 1 pool.", "Swaps paused");

    mockCoin({ poolCount: 2, totalTvlUsd: 5e5, effectiveTvlUsd: 0, effectiveDepth: { coverage: "unavailable", amountUsd: null, pausedPoolCount: 1, unknownPoolCount: 1 } });
    view.rerender(<DexLiquidityCard stablecoinId="usdc-circle" />);
    expect(screen.getByText("Effective liquidity").nextElementSibling?.textContent).toBe("—");
    expectText(/Liquidity Score is unrated because swap availability/);

    mockCoin({ poolCount: 2, totalTvlUsd: null, effectiveTvlUsd: null });
    view.rerender(<DexLiquidityCard stablecoinId="usdc-circle" />);
    expect(screen.getByText("Effective liquidity").nextElementSibling?.textContent).toBe("—");
    expectText("N/A");

    mockCoin({ totalVolume24hUsd: 2_890_000, totalVolume7dUsd: null, poolCount: 1, chainCount: 1 }, "gusd-gate");
    view.rerender(<DexLiquidityCard stablecoinId="gusd-gate" />);
    expect(screen.getAllByText("7d volume")[0]!.nextElementSibling?.textContent).toBe("—");
    expect(view.container.textContent).toContain("$2.89M");

    mockCoin({ poolCount: 1, totalTvlUsd: 1_000 }, "usdk-kast");
    mockHistory([mkPt(), mkPt({ date: 1_775_779_200 })]);
    view.rerender(<DexLiquidityCard stablecoinId="usdk-kast" />);
    expectText(noDirectMarket);
    toggleMarketBreakdown(view.container);
    expectText("Pharos tracked the last 90 days but found no direct-token DEX liquidity evidence for this asset.", "Related-asset liquidity is intentionally not merged into the canonical Liquidity Score.");
    expect(screen.queryByLabelText("TVL trend chart")).toBeNull();
  });

  describe("pool text retention", () => {
    const tableId = "dex-liquidity-top-pools-table", chartName = "TVL trend chart";
    const poolTables = () => screen.queryAllByTestId(tableId);
    const trendCharts = () => screen.queryAllByLabelText(chartName, { selector: '[role="figure"]' });
    const renderCard = (poolCount = 6, pools = Array.from({ length: 6 }, (_, i) => makePool(i))) => {
      mockCoin({ poolCount, totalTvlUsd: 1e6, topPools: pools }); mockHistory([measured(1_000), measured(1_200, 1_775_779_200)]);
      return renderCoin().container;
    };

    it("keeps bounded pool table mounted in closed fold, mounts chart on first open, preserves order, and retains both on close", () => {
      const c = renderCard();
      expect([marketBreakdown(c).open, poolTables().length, poolTables()[0]!.querySelectorAll("tbody tr").length, trendCharts().length]).toEqual([false, 1, 5, 0]);
      expect(poolTables()[0]!.textContent).toContain("POOL0"); expect(poolTables()[0]!.textContent).toContain("(curve)");
      expect(c.textContent).toContain("Top 5 of 6 pools"); expect(useDexLiquidityHistoryMock).not.toHaveBeenCalled();
      toggleMarketBreakdown(c);
      expect([useDexLiquidityHistoryMock.mock.calls.length, poolTables().length, trendCharts().length, poolTables()[0]!.querySelectorAll("tbody tr").length]).toEqual([1, 1, 1, 5]);
      const order = marketBreakdown(c).querySelectorAll(`[data-testid="${tableId}"], [role="figure"][aria-label="${chartName}"]`);
      expect(Array.from(order)).toEqual([poolTables()[0], trendCharts()[0]]);
      toggleMarketBreakdown(c, false);
      expect([poolTables().length, trendCharts().length]).toEqual([1, 1]);
    });

    it("renders sub-cent pool prices, reviewed LP locks, authoritative counts, and empty pool state", () => {
      renderCard(1, [{ ...makePool(), price: 0.000061 }]);
      expect(poolTables()[0]!.textContent).toContain("$0.000061"); expect(poolTables()[0]!.textContent).not.toContain("$0.0001");
      const holder = "0xbddab785b306bcd9fb056da189615cc8ece1d823";
      const c2 = renderCard(1, [{ ...makePool(), tvlUsd: 4e6, extra: { organicFraction: 1, permanentLiquidity: { lpShare: 0.8901, chain: "ethereum", lpToken: "0x1", holder, proof: "no-call-bytecode", verifiedAtBlock: 1 } } }]);
      expect(c2.textContent).toContain("Permanent liquidity: 89% of the POOL0 pool on Curve, about $3.56M, can never be withdrawn.");
      expect(poolTables()[1]!.textContent).toContain("89% permanent");
      expect(marketBreakdown(c2).querySelector(`a[href$="/address/${holder}"]`)?.textContent).toBe("0xbdda...d823");
      const c3 = renderCard(9);
      expect(poolTables()[2]!.querySelectorAll("tbody tr")).toHaveLength(5); expect(c3.textContent).toContain("Top 5 of 9 pools");
      const c4 = renderCard(1, []);
      expect(c4.textContent).not.toContain("Top pools"); expect(c4.textContent).not.toMatch(/\d+ of \d+ pools/);
    });
  });

  describe("DEC-19 volume availability", () => {
    const asOfSec = 1_790_000_000, clock = { asOfSec, maxObservationAgeSec: 86_400 };
    const fresh = (volumeUsd: number | null): DexPoolVolumeObservationInput => ({ volumeUsd, observedAtSec: asOfSec - 600 });
    const aged: DexPoolVolumeObservationInput = { volumeUsd: 50_000, observedAtSec: asOfSec - 180 * 3600 };
    const renderWindows = (pools: DexPoolVolumeObservationInput[], o: Parameters<typeof makeDexLiquidityData>[0] = {}) => {
      const day = summarizeDexVolumeWindow(pools, "24h", clock), week = summarizeDexVolumeWindow(pools, "7d", clock);
      mockCoin({ totalTvlUsd: 1e6, poolCount: pools.length, chainCount: 1, liquidityScore: 60, totalVolume24hUsd: day.measuredUsd, totalVolume7dUsd: week.measuredUsd, volume24hAvailability: day.availability, volume7dAvailability: week.availability, ...o });
      renderCoin();
      return ["24h volume", "7d volume"].map((l) => { const v = screen.getAllByText(l)[0]!.nextElementSibling!; return { value: v.textContent, detail: v.nextElementSibling?.textContent ?? null }; });
    };

    it.each([
      ["complete zero", [fresh(0), fresh(0)], formatCurrency(0), null],
      ["all-missing", [fresh(null), fresh(null)], "—", "Not observed"],
      ["stale", [aged], "—", "Stale observations"],
      ["zero partial", [fresh(0), fresh(null)], "—", "Partial coverage"],
    ] as const)("renders %s 24h/7d windows accurately", (_name, pools, value, detail) => {
      expect(renderWindows([...pools])).toEqual([{ value, detail }, { value, detail }]);
    });

    it("headlines partial lower bound with qualifier and explains activity NR", () => {
      const bound = { value: `≥\u00a0${formatCurrency(40_000)}`, detail: "Partial coverage" };
      expect(renderWindows([fresh(40_000), fresh(null)], { scoreComponents: { tvlDepth: 89, volumeActivity: 72, poolQuality: 60, durability: 70, pairDiversity: 100 } })).toEqual([bound, bound]);
      expectText("Diversity 100 and TVL Depth 89 carry the score; Pool Quality 60 is the softest.");
      cleanup();
      renderWindows([fresh(40_000), fresh(null)], { liquidityScore: null, scoreComponents: { tvlDepth: 70, volumeActivity: null, poolQuality: 60, durability: 50, pairDiversity: 10 } });
      expectText(/^Liquidity Score is not rated:/, "Score breakdown");
      expect([screen.queryByText(noDirectMarket), screen.queryByText("Not rated"), screen.queryByText("NR")]).toEqual([null, null, null]);
      expect(screen.getByLabelText("Not rated").textContent).toBe("–");
    });
  });
});
