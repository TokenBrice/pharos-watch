// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FlowRunLine } from "@/components/mint-burn/flow-run-line";
import { buildRunLineModel } from "@/lib/flow-run-line-model";
import { GAUGE_BAND_RANGES } from "@shared/lib/mint-burn-gauge-bands";
import { makeMintBurnFlowCoin } from "@/test-utils/mint-burn-fixtures";
import type { MintBurnGauge } from "@shared/types/mint-burn";
import { FlowWeekReceipt } from "@/components/mint-burn/flow-week-receipt";

const mainPlot = (container: HTMLElement) =>
  [...container.querySelectorAll("svg")].find((svg) => svg.getAttribute("viewBox")?.startsWith("0 0 200"));

const gauge = (overrides: Partial<MintBurnGauge> = {}): MintBurnGauge => ({
  score: -6,
  band: "NEUTRAL",
  intensitySemantics: "signed-v2",
  flightToQuality: false,
  flightIntensity: 0,
  trackedCoins: 3,
  trackedMcapUsd: 300,
  ...overrides,
});

const coins = [
  makeMintBurnFlowCoin({ stablecoinId: "usdc-circle", symbol: "USDC", pressureShiftScore: -10, gaugeWeightUsd: 160 }),
  makeMintBurnFlowCoin({ stablecoinId: "usdg-global", symbol: "USDG", pressureShiftScore: 20, gaugeWeightUsd: 40 }),
  makeMintBurnFlowCoin({
    stablecoinId: "usdt-tether",
    symbol: "USDT",
    pressureShiftScore: null,
    has24hActivity: false,
    mintCount24h: 0,
    burnCount24h: 0,
    mintVolume24hUsd: 0,
    burnVolume24hUsd: 0,
    netFlow24hUsd: 0,
    gaugeWeightUsd: 100,
  }),
];

describe("FlowRunLine", () => {
  it("places each tick and the rule at score + 100 on the 0–200 axis, over zones from the shared bands", () => {
    const { container } = render(<FlowRunLine model={buildRunLineModel(gauge(), coins)} />);
    const plot = mainPlot(container)!;
    const xs = [...plot.querySelectorAll("line[stroke='currentColor']")].map((line) => line.getAttribute("x1"));

    expect(xs).toContain("90"); // USDC at -10
    expect(xs).toContain("120"); // USDG at +20
    expect(xs).toContain("94"); // the gauge rule at -6
    // Dashed guides at every inner band edge, derived from GAUGE_BAND_RANGES.
    const guides = [...plot.querySelectorAll("line[stroke-dasharray='2 4']")].map((line) => Number(line.getAttribute("x1")));
    expect(guides).toEqual(GAUGE_BAND_RANGES.slice(1).map((range) => range.min + 100));
    const zones = [...container.querySelectorAll<HTMLElement>("[style*='width']")]
      .filter((zone) => GAUGE_BAND_RANGES.some((range) => zone.textContent === { CRISIS: "Crisis", STRESS: "Stress", CAUTIOUS: "Cautious", NEUTRAL: "Neutral", HEALTHY: "Healthy", CONFIDENT: "Confident", SURGE: "Surge" }[range.band]))
      .map((zone) => zone.style.width);
    expect(zones).toEqual(GAUGE_BAND_RANGES.map((range) => `${(range.max - range.min) / 2}%`));
  });

  it("counts coins outside the score and lists every coin in the equivalent table", () => {
    render(<FlowRunLine model={buildRunLineModel(gauge(), coins)} />);

    expect(screen.getByText("not in score").previousElementSibling?.textContent).toBe("1");
    expect(screen.getAllByRole("row")).toHaveLength(1 + coins.length);
    expect(screen.getByText("No 24h mint or burn")).toBeTruthy();
  });

  it("draws no rule and says so when the gauge is not rated", () => {
    const { container } = render(<FlowRunLine model={buildRunLineModel(gauge({ score: null, band: null }), [])} />);

    expect(screen.getByText("Gauge not rated")).toBeTruthy();
    expect(container.querySelector("line[stroke-width='3']")).toBeNull();
    expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(/not rated/);
  });

  it("collapses the stage when per-coin weights are not published", () => {
    const legacy = coins.map(({ gaugeWeightUsd: _omit, ...coin }) => coin);
    const { container } = render(<FlowRunLine model={buildRunLineModel(gauge(), legacy)} />);

    expect(mainPlot(container)?.getAttribute("viewBox")).toBe("0 0 200 72");
  });

  it("does not draw an unavailable weight at the collapsed-stage height beside weighted stubs", () => {
    const unavailable = makeMintBurnFlowCoin({ stablecoinId: "coin-c", symbol: "COINC", pressureShiftScore: 5, gaugeWeightUsd: null });
    const model = buildRunLineModel(gauge(), [...coins, unavailable]);
    const { container } = render(<FlowRunLine model={model} />);

    const gutter = [...container.querySelectorAll("svg")].find((svg) => svg.getAttribute("viewBox") === "0 0 100 190")!;
    const ticks = [...gutter.querySelectorAll("line[stroke-dasharray='3 3']")];
    // The weighted stage draws only stubs with a published positive weight.
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.every((line) => Number(line.getAttribute("y1")) - Number(line.getAttribute("y2")) > 36)).toBe(true);
    // The unavailable-weight coin stays counted and tabulated.
    expect(model.stubs.map((stub) => stub.id)).toContain("coin-c");
    expect(screen.getByText("Weight unavailable")).toBeTruthy();
  });

  it("stacks coincident -100 edge labels in 2D without dropping them below their tick tops", () => {
    // With this ratio, adding 13px then subtracting the fractional origin loses a fraction of a pixel.
    const edgeCoins = [
      makeMintBurnFlowCoin({ stablecoinId: "usde-ethena", symbol: "USDe", pressureShiftScore: -100, gaugeWeightUsd: 229 }),
      makeMintBurnFlowCoin({ stablecoinId: "reusd-resupply", symbol: "reUSD", pressureShiftScore: -100, gaugeWeightUsd: 201 }),
      makeMintBurnFlowCoin({ stablecoinId: "usdc-circle", symbol: "USDC", pressureShiftScore: 10, gaugeWeightUsd: 20000 }),
    ];
    const { container } = render(<FlowRunLine model={buildRunLineModel(gauge({ score: -18, band: "CAUTIOUS" }), edgeCoins)} />);
    const labelNodes = [...container.querySelectorAll<HTMLElement>("span.pharos-numeric.absolute")];
    const usde = labelNodes.find((el) => el.textContent === "USDe");
    const reusd = labelNodes.find((el) => el.textContent === "reUSD");
    expect(usde).toBeTruthy();
    expect(reusd).toBeTruthy();

    const usdeBottom = Number.parseFloat(usde!.style.bottom);
    const reusdBottom = Number.parseFloat(reusd!.style.bottom);
    // Both edge-anchored labels sit above their ticks (no negative LABEL_LINE_PX shift) and stay >= 13px apart.
    expect(usdeBottom).toBeGreaterThanOrEqual(6 + (190 - 6) * Math.sqrt(229 / 20000) + 4 - 0.1);
    expect(reusdBottom).toBeGreaterThanOrEqual(6 + (190 - 6) * Math.sqrt(201 / 20000) + 4 - 0.1);
    expect(Math.abs(usdeBottom - reusdBottom)).toBeGreaterThanOrEqual(13);
  });

  it("renders focusable and clickable tick buttons that invoke onSelectCoin without nesting inside role=img", () => {
    const onSelectCoin = vi.fn();
    const { container } = render(
      <FlowRunLine
        model={buildRunLineModel(gauge(), coins)}
        selectedCoinId="usdc-circle"
        onSelectCoin={onSelectCoin}
      />,
    );

    const tickButton = container.querySelector<HTMLButtonElement>('button[data-run-line-coin-id="usdc-circle"]');
    expect(tickButton).toBeTruthy();
    expect(tickButton!.getAttribute("aria-pressed")).toBe("true");
    expect(tickButton!.closest('[role="img"]')).toBeNull();
    fireEvent.click(tickButton!);
    expect(onSelectCoin).toHaveBeenCalledExactlyOnceWith("usdc-circle");
  });
});

describe("FlowWeekReceipt", () => {
  it("carries the week (the hero owns the 24h receipt), the leaders and the scope caveat", () => {
    const { container } = render(
      <FlowWeekReceipt
        coins={[
          makeMintBurnFlowCoin({ stablecoinId: "usdc-circle", symbol: "USDC", netFlow24hUsd: 25_000_000, netFlow7dUsd: 40_000_000 }),
          makeMintBurnFlowCoin({ stablecoinId: "usdt-tether", symbol: "USDT", netFlow24hUsd: -9_000_000, netFlow7dUsd: -5_000_000 }),
        ]}
        weeklyHourly={[
          { hourTs: 1, mintVolumeUsd: 10_000_000, burnVolumeUsd: 3_000_000, netFlowUsd: 7_000_000, valuation: "complete" },
        ]}
        scopeLabel="Configured issuance chains"
        hourlyScopeLabel="Tron"
      />,
    );

    expect(screen.getByText("Minted 7d")).toBeTruthy();
    expect(screen.getByText("$10.00M")).toBeTruthy();
    expect(screen.getByText("Burned 7d")).toBeTruthy();
    expect(screen.getByText("$3.00M")).toBeTruthy();
    expect(screen.getByText("+$35.00M")).toBeTruthy();
    expect(container.textContent).not.toMatch(/Printed|Shredded|Minted 24h|Burned 24h|Net 24h/);
    // Leaders share the fold's 7-day window.
    expect(screen.getByText("Top net minter, 7d")).toBeTruthy();
    expect(screen.getByText("USDC +$40.00M")).toBeTruthy();
    expect(screen.getByText("USDT -$5.00M")).toBeTruthy();
    expect(screen.getByText("Coverage metadata unavailable")).toBeTruthy();
    expect(screen.getByText(/not market-wide supply creation or redemption/)).toBeTruthy();
    expect(container.textContent).toContain("Hourly volume scope: Tron. Net and leaders: Configured issuance chains.");
  });

  it("prints Unavailable, not None, for absent leaders when no 7d net is displayable", () => {
    render(<FlowWeekReceipt coins={[makeMintBurnFlowCoin({ netFlow7dUsd: null })]} weeklyHourly={[]} scopeLabel="Configured issuance chains" />);
    expect(screen.getAllByText("Unavailable").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("None")).toBeNull();
  });

  it("keeps None for an observed absence of leaders", () => {
    render(<FlowWeekReceipt coins={[makeMintBurnFlowCoin({ netFlow7dUsd: 0 })]} weeklyHourly={[]} scopeLabel="Configured issuance chains" />);
    expect(screen.getAllByText("None")).toHaveLength(2);
  });

  it("renders weekly volumes as NR without hourly data, never $0", () => {
    render(<FlowWeekReceipt coins={[makeMintBurnFlowCoin()]} weeklyHourly={[]} scopeLabel="Configured issuance chains" />);

    expect(screen.getAllByText("NR")).toHaveLength(2);
    expect(screen.queryByText("$0.00")).toBeNull();
  });
});
