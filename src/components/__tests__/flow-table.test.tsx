// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { MintBurnCoinFlow } from "@shared/types/mint-burn";
import { FlowTable } from "@/components/mint-burn/flow-table";
import { makeMintBurnCoinValuation, makeMintBurnFlowCoin } from "@/test-utils/mint-burn-fixtures";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/lib/logos", () => ({
  logosById: {},
}));

const prefetch = vi.fn();
vi.mock("@/hooks/use-prefetch-stablecoin", () => ({ usePrefetchStablecoin: () => prefetch }));

const coin = {
  stablecoinId: "usdt-tether",
  symbol: "USDT",
  pressureShiftScore: -18,
  pressureShiftState: "worsening" as const,
  netFlowDirection24h: "burning" as const,
  has24hActivity: true,
  baselineDailyNetUsd: 0,
  baselineDailyAbsUsd: 10_000_000,
  baselineDataDays: 14,
  netFlow24hUsd: -12_000_000,
  mintVolume24hUsd: 8_000_000,
  burnVolume24hUsd: 20_000_000,
  mintCount24h: 4,
  burnCount24h: 6,
  netFlow7dUsd: -15_000_000,
  netFlow30dUsd: -30_000_000,
  netFlow90dUsd: -45_000_000,
  largestEvent24h: null,
  coverage: {
    startBlock: 21_900_000,
    lastSyncedBlock: 22_000_000,
    lagBlocks: 0,
    historyStartAt: 1_700_000_000,
    has24hWindow: true,
    has30dWindow: false,
    has90dWindow: false,
    isPartial: true,
    status: "partial-history" as const,
  },
};

const table = (coins: MintBurnCoinFlow[]) => renderToStaticMarkup(<FlowTable coins={coins} isLoading={false} />);

describe("FlowTable", () => {
  it("qualifies an unresolved zero burn subtotal without hiding the coin or ranking its net", () => {
    const classification = { completeness: "partial" as const, mintCompleteness: "complete" as const,
      burnCompleteness: "partial" as const, unresolvedMintEventCount: 0, unresolvedBurnEventCount: 1,
      unavailableReason: "classification-unresolved" as const };
    const { container } = render(<FlowTable isLoading={false} coins={[makeMintBurnFlowCoin({
      stablecoinId: "usdg-global", symbol: "USDG", mintVolume24hUsd: 20_000, burnVolume24hUsd: 0,
      classification: { window24h: classification, baseline: classification, netFlow7d: classification,
        netFlow30d: classification, netFlow90d: classification },
    })]} />);
    expect(screen.getByText("USDG")).toBeTruthy();
    expect(screen.getByTitle("Observed subtotal, lower bound: 1 event requires classification review").textContent).toContain("≥");
    expect(container.textContent).toContain("classification review required");
    expect(container.textContent).not.toContain("-$3.00M");
    expect(screen.getByText("Largest valued event")).toBeTruthy();
  });

  it("exposes legacy pre-cutover scan provenance on the coin pressure tooltip", () => {
    const html = table([{
      ...coin, coverage: { ...coin.coverage, provenance: "legacy-pre-cutover" },
    }]);
    expect(html).toContain('title="24h scan evidence uses legacy pre-cutover coverage, not durable-v2 scan proof."');
  });

  it("uses the window-specific provenance before the coin-wide fallback", () => {
    const durable = { complete: true, unavailableReason: null, provenance: "durable-v2" } as const;
    const html = table([{
      ...coin, coverage: { ...coin.coverage, provenance: "legacy-pre-cutover",
        windows: { window24h: durable, window7d: durable, window30d: durable, window90d: durable } },
    }]);
    expect(html).not.toContain("not durable-v2 scan proof");
  });

  it("labels colliding tickers by registry identity even when only one collision member is shown", () => {
    const html = table([{ ...coin, stablecoinId: "ousd-open-standard", symbol: "OUSD" }]);
    expect(html).toContain("OUSD (Open USD)");
    expect(html).toContain('aria-label="Open OUSD (Open USD) flow detail"');
  });

  it("renders coverage badge and partial long-window indicators", () => {
    const gho = { ...coin, stablecoinId: "gho-aave", symbol: "GHO" };
    const { container } = render(<FlowTable coins={[gho]} isLoading={false} />);
    const link = screen.getByRole("link", { name: "Open GHO profile" }), row = link.closest("tr")!;
    expect(link.getAttribute("href")).toBe("/stablecoin/gho-aave/");
    expect(within(row).getByRole("link", { name: "Open GHO flow detail" }).getAttribute("href")).toBe("/stablecoin/gho-aave/#flows");
    expect(screen.getAllByRole("row")).toContain(row);
    expect(screen.getAllByRole("columnheader")).toHaveLength(9);
    expect(within(row).getAllByRole("cell")).toHaveLength(9);
    expect(row.getAttribute("tabindex")).toBeNull();
    fireEvent.focus(link);
    fireEvent.mouseEnter(row);
    expect(prefetch.mock.calls).toEqual([[gho.stablecoinId], [gho.stablecoinId]]);
    const sort = screen.getByRole("button", { name: "Sort by Net 90d" });
    fireEvent.click(sort);
    expect(sort.closest("th")?.getAttribute("aria-sort")).toBe("descending");
    const html = container.innerHTML;
    expect(html).toContain("Partial history");
    expect((html.match(/partial/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("renders a burn-side partial 24h net as an upper bound and its incomplete volume as a lower bound", () => {
    const html = table([{
      ...coin,
      valuation: makeMintBurnCoinValuation(
        { completeness: "partial", burnCompleteness: "partial", unpricedBurnEventCount: 3 },
        { netFlow7d: "partial" },
      ),
    }]);

    // Only burns are unpriced, so the known net is a ceiling: shown as "≤", never as the net itself.
    for (const text of ["≤ -$12.00M", "Upper bound: 0 mint / 3 burn events unpriced; unpriced burns can only lower the net", "≥ $20.00M", "-$30.00M"]) expect(html).toContain(text);
    for (const text of ["-$15.00M", "≥ $8.00M"]) expect(html).not.toContain(text);
    expect(html.replaceAll("≤ -$12.00M", "")).not.toContain("-$12.00M");
  });

  it("renders a null net as unavailable instead of $0", () => {
    const html = table([{ ...coin, netFlow24hUsd: null, netFlowDirection24h: null }]);

    expect(html).not.toContain("$0.00");
    expect(html).toContain("Signed net unavailable");
  });

  it("retains unknown scan activity in the default table instead of hiding it as idle", () => {
    const unknown = {
      ...coin,
      has24hActivity: null,
      netFlowDirection24h: null,
      pressureShiftScore: null,
      pressureShiftState: "nr" as const,
      mintVolume24hUsd: 0,
      burnVolume24hUsd: 0,
      mintCount24h: 0,
      burnCount24h: 0,
      netFlow24hUsd: null,
      netFlow7dUsd: null,
      netFlow30dUsd: null,
      netFlow90dUsd: null,
      valuation: makeMintBurnCoinValuation(),
    };
    const html = table([unknown, { ...unknown, stablecoinId: "usdc-circle", symbol: "USDC", has24hActivity: false, netFlow24hUsd: 0 }]);
    for (const text of ['aria-label="Open USDT flow detail"', 'data-reason-codes="activity-unknown"', "signed net unavailable"]) expect(html).toContain(text);
    expect(html).not.toContain('aria-label="Open USDC flow detail"');
  });

  it.each([0, 100])("labels fully priced unscanned gross volumes (%i) as observed lower bounds", (volume) => {
    const incomplete = { complete: false, unavailableReason: "scan-coverage-incomplete" as const };
    const html = table([{
      ...coin,
      has24hActivity: null,
      observed24hActivity: volume > 0,
      netFlow24hUsd: null,
      netFlowDirection24h: null,
      mintVolume24hUsd: volume,
      burnVolume24hUsd: 0,
      totalsSemantics: "observed-subtotals",
      valuation: makeMintBurnCoinValuation(),
      coverage: { ...coin.coverage, has24hWindow: false, windows: {
        window24h: incomplete, window7d: incomplete, window30d: incomplete, window90d: incomplete,
      } },
    }]);
    for (const text of [`≥ $${volume.toFixed(2)}`, "≥ $0.00", "Observed subtotal, lower bound: scan coverage incomplete"]) expect(html).toContain(text);
    expect(html).not.toContain("events unpriced");
  });

  it("ranks worst pressure against the 30-day norm first, with NR last", () => {
    const html = table([
      { ...coin, stablecoinId: "usdc-circle", symbol: "USDC", pressureShiftScore: 12, pressureShiftState: "improving" },
      { ...coin, stablecoinId: "dai-makerdao", symbol: "DAI", pressureShiftScore: null, pressureShiftState: "nr" },
      { ...coin, pressureShiftScore: -60 },
    ]);

    const order = ["USDT", "USDC", "DAI"].map((symbol) => html.indexOf(`Open ${symbol} flow detail`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("consolidates coverage-unknown nets into a single toolbar OpsStatusChip naming every affected window", () => {
    // A payload without `valuation` is coverage-unknown on every window.
    const { container } = render(<FlowTable coins={[coin]} isLoading={false} />);

    const chips = container.querySelectorAll('[data-reason-codes="valuation-unknown"]');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toContain("Unverified");
    expect(container.innerHTML).not.toMatch(/align-super[^>]*>\*</);
    // The per-cell reason stays available to assistive tech.
    expect(container.innerHTML).toContain("(coverage unknown)");

    fireEvent.click(chips[0]!);
    for (const label of ["Net 24h", "Net 7d", "Net 30d", "Net 90d"]) {
      expect(document.body.textContent).toContain(label);
    }
  });

  it("filters rows by search query and triage pills, and highlights a selected run-line coin", () => {
    const mintingCoin = makeMintBurnFlowCoin({
      stablecoinId: "usdc-circle",
      symbol: "USDC",
      pressureShiftScore: 45,
      pressureShiftState: "improving",
      netFlowDirection24h: "minting",
      netFlow24hUsd: 25_000_000,
    });
    const burningCoin = {
      ...coin,
      pressureShiftScore: -60,
      netFlowDirection24h: "burning" as const,
      netFlow24hUsd: -12_000_000,
    };

    const { rerender } = render(
      <FlowTable coins={[mintingCoin, burningCoin]} isLoading={false} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Net minting" }));
    expect(screen.getByRole("link", { name: "Open USDC flow detail" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open USDT flow detail" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "High intensity" }));
    expect(screen.getByRole("link", { name: "Open USDC flow detail" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open USDT flow detail" })).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "Search flow coins by name or symbol" }), {
      target: { value: "usdt" },
    });
    expect(screen.queryByRole("link", { name: "Open USDC flow detail" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open USDT flow detail" })).toBeTruthy();

    // Selecting USDC from FlowRunLine resets active filters so the target row is visible and highlighted.
    rerender(
      <FlowTable
        coins={[mintingCoin, burningCoin]}
        isLoading={false}
        highlightedCoinId="usdc-circle"
        highlightRequestKey={1}
      />,
    );
    const highlightedRow = document.getElementById("flow-row-usdc-circle");
    expect(highlightedRow).toBeTruthy();
    expect(highlightedRow?.className).toContain("bg-muted/40");

    // Typing in search while a coin remains highlighted must not steal focus back to the row link.
    const searchInput = screen.getByRole("textbox", { name: "Search flow coins by name or symbol" });
    searchInput.focus();
    fireEvent.change(searchInput, { target: { value: "u" } });
    expect(document.activeElement).toBe(searchInput);
  });
});
