// @vitest-environment jsdom
import { fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StablecoinTable } from "@/components/stablecoin-directory/stablecoin-table";
import { cleanupFrontendTest, installMatchMediaMock, resetBrowserStorage } from "@/test-utils/frontend";
import { buildV9SafetyTableMap } from "@/lib/safety-score-v9-consumers";
import { makeReportCardsV9Response, makeV9Card } from "@/test/fixtures/safety-score-v9";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import { CLIENT_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { makeDexLiquidityData } from "@/test/fixtures/dex-liquidity";
import { makePegSummaryCoin } from "@/test-utils/peg-summary-fixtures";

const push = vi.fn();
const render = (ui: React.ReactNode) => {
  const client = new QueryClient();
  return rtlRender(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};

const { downloadCsvMock } = vi.hoisted(() => ({
  downloadCsvMock: vi.fn(),
}));

vi.mock("@/lib/exports/csv", () => ({ downloadCsvWithPreamble: downloadCsvMock }));
vi.mock("@/components/table-toolbar", () => ({ TableToolbar: ({ onExport }: { onExport: () => void }) => <div data-testid="table-toolbar"><button onClick={onExport}>Export CSV</button></div> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/hooks/use-prefetch-stablecoin", () => ({ usePrefetchStablecoin: () => vi.fn() }));
afterEach(cleanupFrontendTest);

const coin = makeStablecoin({
  id: "usdt-tether", name: "Tether", symbol: "USDT", pegType: "peggedUSD", price: 1,
  circulating: { peggedUSD: 100_000_000 }, circulatingPrevDay: { peggedUSD: 99_000_000 },
  circulatingPrevWeek: { peggedUSD: 98_000_000 }, circulatingPrevMonth: { peggedUSD: 97_000_000 }, chainCirculating: {}, chains: ["Ethereum"],
});
const usdc = makeStablecoin({ ...coin, id: "usdc-circle", name: "USD Coin", symbol: "USDC", circulating: { peggedUSD: 50_000_000 } });
const dai = makeStablecoin({ ...coin, id: "dai-makerdao", name: "Dai", symbol: "DAI", circulating: { peggedUSD: 90_000_000 } });
const lusd = makeStablecoin({ ...coin, id: "lusd-liquity", name: "Liquity USD", symbol: "LUSD", circulating: { peggedUSD: 75_000_000 } });
const ALL_DESKTOP_COLS = ["rank", "name", "price", "peg", "mcap", "change24h", "change7d", "grade", "stability", "liquidity", "blacklistable", "backing", "type"] as const;

const reportCardsResponse = makeReportCardsV9Response({
  cards: [
    makeV9Card({ id: "dai-makerdao", accessPosture: { ...makeV9Card().accessPosture, freezeExposure: "upstream" } }),
    makeV9Card({ id: "lusd-liquity", accessPosture: { ...makeV9Card().accessPosture, freezeExposure: "possible" } }),
    makeV9Card({ id: "usdt-tether" }),
  ],
});
const reportCardsProjection = buildV9SafetyTableMap(reportCardsResponse, reportCardsResponse.safetyScoreIdentity);
if (reportCardsProjection.status !== "available") throw new Error(reportCardsProjection.reason);
const reportCards = reportCardsProjection.value;
const overviewRows = CLIENT_ACTIVE_STABLECOINS.slice(0, 45).map((m, i) => makeStablecoin({ id: m.id, name: m.name, symbol: m.symbol, circulating: { peggedUSD: 1_000_000 - i } }));
const directoryRows = CLIENT_ACTIVE_STABLECOINS.slice(0, 105).map((m, i) => makeStablecoin({ id: m.id, name: m.name, symbol: m.symbol, circulating: { peggedUSD: 1_000_000 - i } }));
const setCols = (cols: readonly string[], key = "pharos-table-columns") => localStorage.setItem(key, JSON.stringify(cols));

describe("StablecoinTable", () => {
  beforeEach(() => {
    resetBrowserStorage();
    push.mockReset();
    installMatchMediaMock(false);
    HTMLElement.prototype.scrollTo = vi.fn();
    downloadCsvMock.mockClear();
  });

  it("labels each directory and CSV change column by the USD balances it displays", () => {
    setCols(["name", "change24h", "change7d"]);
    render(<StablecoinTable data={[{ ...coin, supplyChangeBaselines: { day: { observedAt: 1_790_000_000, circulatingUsd: 99_000_000, circulatingNative: null } } }]} isLoading={false} activeFilters={[]} />);
    expect([screen.getByText(/MCap columns compare dated USD market caps/), screen.getByRole("button", { name: "Sort by MCap 24h" }), screen.getByRole("button", { name: "Sort by 7d" })]).toEqual([expect.anything(), expect.anything(), expect.anything()]);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(downloadCsvMock.mock.calls[0][1]).toEqual(expect.arrayContaining([expect.objectContaining({ header: "24h Market Cap Change (%)" }), expect.objectContaining({ header: "7d Change (%)" })]));
  });

  it("reads a missing stablecoins payload as unavailable instead of an empty filter result", () => {
    const { rerender } = render(<StablecoinTable data={undefined} isLoading={false} activeFilters={["usd-peg"]} />);
    expect([screen.queryByText("No stablecoins match your filters"), screen.getByText("No stablecoin data available")]).toEqual([null, expect.anything()]);
    rerender(<StablecoinTable data={[]} isLoading={false} activeFilters={["usd-peg"]} />);
    expect(screen.getByText("No stablecoins match your filters")).toBeTruthy();
  });

  it("reads a failed stablecoins read as unreachable data instead of an empty market", () => {
    const { rerender } = render(<StablecoinTable data={undefined} isLoading={false} activeFilters={[]} unavailable />);
    expect([screen.queryByText("No stablecoin data available"), screen.getByText("We couldn't reach the data.")]).toEqual([null, expect.anything()]);
    rerender(<StablecoinTable data={[]} isLoading={false} activeFilters={[]} />);
    expect(screen.getByText("No stablecoin data available")).toBeTruthy();
  });

  it("threads supplied source generations through the table model into the CSV preamble", () => {
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} pegScores={new Map()} dexLiquidity={{}} reportCards={{}} reportCardsMethodologyVersion="10.01" sourceGenerations={{ stablecoins: 1_725_192_000, pegSummary: null, dexLiquidity: 1_725_191_940, reportCards: null }} />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(downloadCsvMock).toHaveBeenCalledOnce();
    expect(downloadCsvMock.mock.calls[0][3]).toMatchObject({
      asOfISO: "2024-09-01T11:59:00.000Z", methodologyLabel: "published source values · safety-score v10.01",
      sourceGenerations: { stablecoins: "2024-09-01T12:00:00.000Z", pegSummary: null, dexLiquidity: "2024-09-01T11:59:00.000Z", reportCards: null },
    });
  });

  it("normalizes persisted column visibility from localStorage", async () => {
    setCols(["mcap", "bogus"]);
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} />);
    await waitFor(() => expect([screen.getByText("Market cap"), screen.queryByText("Price")]).toEqual([expect.anything(), null]));
  });

  it("keeps desktop column preferences from overriding mobile defaults", async () => {
    installMatchMediaMock(true);
    setCols(ALL_DESKTOP_COLS);
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} reportCards={reportCards} />);
    await waitFor(() => {
      expect([screen.getByText("Market cap"), screen.queryByText("Blacklist"), screen.queryByText("Peg Score"), screen.getByTitle(/mint control posture/i).textContent])
        .toEqual([expect.anything(), null, null, expect.stringContaining("Mint")]);
    });
  });

  it("honors mobile-specific column preferences on mobile", async () => {
    installMatchMediaMock(true);
    setCols(["rank", "name", "blacklistable"], "pharos-table-columns-mobile");
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} reportCards={reportCards} />);
    await waitFor(() => { expect(screen.getAllByText("Blacklist").length).toBeGreaterThan(0); expect(screen.queryByText("Market cap")).toBeNull(); });
  });

  it("renders the blacklistable column when enabled", () => {
    setCols(["mcap", "blacklistable"]);
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} reportCards={reportCards} />);
    expect(screen.getAllByText("Blacklist").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Yes").length).toBeGreaterThan(0);
  });

  it("renders upstream FreezeWatch status without source-link affordance", () => {
    setCols(["name", "blacklistable"]);
    render(<StablecoinTable data={[dai]} isLoading={false} activeFilters={[]} reportCards={reportCards} />);
    expect([screen.getByText("Upstream"), screen.queryByLabelText(/source/i)]).toEqual([expect.anything(), null]);
  });

  it("renders reviewed FreezeWatch status before stale V9 freeze exposure", () => {
    setCols(["name", "blacklistable"]);
    render(<StablecoinTable data={[lusd]} isLoading={false} activeFilters={[]} reportCards={reportCards} />);
    expect([screen.getByText("No"), screen.queryByText("Possible")]).toEqual([expect.anything(), null]);
  });

  it("renders a star control when pinning is enabled", () => {
    const onTogglePinned = vi.fn();
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} onTogglePinnedStablecoin={onTogglePinned} />);
    fireEvent.click(screen.getByRole("button", { name: "Star USDT" }));
    expect(onTogglePinned).toHaveBeenCalledWith("usdt-tether");
    expect(push).not.toHaveBeenCalled();
  });

  it("activates a stablecoin row only for an unmodified cell click without selected text", () => {
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} onTogglePinnedStablecoin={vi.fn()} />);
    const link = screen.getByRole("link", { name: /View Tether \(USDT\) details/i }), cell = link.closest("tr")!.querySelector("td")!;
    const icon = screen.getByRole("button", { name: "Star USDT" }).querySelector("svg")!;
    for (const opts of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) fireEvent.click(cell, opts);
    fireEvent.click(icon);
    link.addEventListener("click", (e) => e.preventDefault(), { once: true });
    fireEvent.click(link);
    expect(push).not.toHaveBeenCalled();
    const sel = window.getSelection()!, range = document.createRange();
    range.selectNodeContents(link);
    sel.addRange(range);
    try { fireEvent.click(cell); expect(push).not.toHaveBeenCalled(); } finally { sel.removeAllRanges(); }
    fireEvent.click(cell);
    expect(push).toHaveBeenCalledExactlyOnceWith("/stablecoin/usdt-tether/");
  });

  it("marks starred row controls as pressed", () => {
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} pinnedStablecoinIds={["usdt-tether"]} onTogglePinnedStablecoin={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Unstar USDT" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows starred stablecoins before the rest of the sorted table", () => {
    const { container } = render(<StablecoinTable data={[coin, usdc]} isLoading={false} activeFilters={[]} pinnedStablecoinIds={["usdc-circle"]} onTogglePinnedStablecoin={vi.fn()} />);
    const rows = Array.from(container.querySelectorAll("tbody tr"));
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("USDC"), expect.stringContaining("USDT")]);
  });

  it("keeps rank values tied to pre-pin sort order", () => {
    setCols(["rank", "name"]);
    render(<StablecoinTable data={[coin, usdc]} isLoading={false} activeFilters={[]} pinnedStablecoinIds={["usdc-circle"]} onTogglePinnedStablecoin={vi.fn()} />);
    expect([screen.getByText("USDC").closest("tr")?.querySelectorAll("td")[1]?.textContent, screen.getByText("USDT").closest("tr")?.querySelectorAll("td")[1]?.textContent]).toEqual(["2", "1"]);
  });

  it("paginates directory tables at 50 rows in page flow and preserves page across metric refreshes", () => {
    const { container, rerender } = render(<StablecoinTable data={directoryRows} isLoading={false} activeFilters={[]} reportCards={reportCards} />);
    const shell = screen.getByTestId("stablecoin-overview-table");
    const viewport = container.querySelector<HTMLElement>("[data-slot='table-viewport']")!;
    expect([container.querySelectorAll("tbody tr").length, shell.getAttribute("data-sticky-mode")]).toEqual([50, "page"]);
    expect(viewport.className).not.toMatch(/overflow-y-auto|max-h-\[/);
    expect(screen.getByText("Page 1 of 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(screen.getByText("Page 2 of 3")).toBeTruthy();
    expect(screen.getAllByText(/Showing/)[0]?.textContent).toBe("Showing 51–100 of 105 stablecoins");
    rerender(<StablecoinTable data={directoryRows.map((r) => ({ ...r }))} isLoading={false} activeFilters={[]} reportCards={{ ...reportCards }} dexLiquidity={{ [directoryRows[0].id]: makeDexLiquidityData({ liquidityScore: 45 }) }} pegScores={new Map([[directoryRows[0].id, makePegSummaryCoin({ id: directoryRows[0].id, pegScore: 80 })]])} />);
    expect(screen.getByText("Page 2 of 3")).toBeTruthy();
  });

  it("preserves the overview page through a metric refresh and clamps it when rows shrink", () => {
    const props = { data: overviewRows, isLoading: false, activeFilters: [] as const, toolbarVariant: "figmaOverview" as const };
    const { rerender } = render(<StablecoinTable {...props} />);
    expect(screen.getByText("Page 1 of 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect([screen.getByText(/Showing/).textContent, screen.getByText("Page 2 of 3")]).toEqual(["Showing 21–40 of 45 stablecoins", expect.anything()]);
    const scrollToMock = vi.mocked(HTMLElement.prototype.scrollTo);
    scrollToMock.mockClear();
    rerender(<StablecoinTable {...props} reportCards={{ ...reportCards }} dexLiquidity={{ [overviewRows[0].id]: makeDexLiquidityData({ liquidityScore: 45 }) }} pegScores={new Map([[overviewRows[0].id, makePegSummaryCoin({ id: overviewRows[0].id, pegScore: 80 })]])} />);
    expect(screen.getByText(/Showing/).textContent).toBe("Showing 21–40 of 45 stablecoins");
    expect(scrollToMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect([screen.getByText(/Showing/).textContent, screen.getByText("Page 3 of 3")]).toEqual(["Showing 41–45 of 45 stablecoins", expect.anything()]);
    rerender(<StablecoinTable {...props} data={overviewRows.slice(0, 25)} />);
    expect([screen.getByText(/Showing/).textContent, screen.getByText("Page 2 of 2"), (screen.getByRole("button", { name: "Go to next page" }) as HTMLButtonElement).disabled])
      .toEqual(["Showing 21–25 of 25 stablecoins", expect.anything(), true]);
  });

  it.each(["search", "filter", "scope", "pin", "sort"] as const)("resets overview navigation for an explicit %s change", (control) => {
    const props = { data: overviewRows, isLoading: false, activeFilters: [] as const, toolbarVariant: "figmaOverview" as const, initialVisibleColumns: ["name", "mcap"] as const };
    const { rerender } = render(<StablecoinTable {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(screen.getByText("Page 2 of 3")).toBeTruthy();
    if (control === "search") rerender(<StablecoinTable {...props} searchQuery={overviewRows[0].symbol} />);
    if (control === "filter") rerender(<StablecoinTable {...props} activeFilters={["usd-peg"]} />);
    if (control === "scope") rerender(<StablecoinTable {...props} eligibleIds={new Set(overviewRows.slice(0, 30).map((r) => r.id))} />);
    if (control === "pin") rerender(<StablecoinTable {...props} pinnedStablecoinIds={[overviewRows[1].id]} />);
    if (control === "sort") fireEvent.click(screen.getByRole("button", { name: "Sort by Name" }));
    expect((screen.getByRole("button", { name: "Go to previous page" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders all 20 overview rows in page flow without the 712px scroll trap or virtualizer", () => {
    const { container } = render(<StablecoinTable data={overviewRows} isLoading={false} activeFilters={[]} toolbarVariant="figmaOverview" initialVisibleColumns={["rank", "name", "price", "mcap"]} />);
    const shell = screen.getByTestId("stablecoin-overview-table"), viewport = container.querySelector<HTMLElement>("[data-slot='table-viewport']")!;
    expect([container.querySelectorAll("tbody tr").length, shell.className, shell.getAttribute("data-sticky-mode")]).toEqual([20, expect.stringContaining("pharos-table-shell"), "page"]);
    expect(shell.className).not.toContain("pharos-overview-table-shell");
    expect(viewport.className).not.toMatch(/pharos-overview-table-viewport|overflow-y-auto/);
  });

  it("prioritizes mobile columns over initialVisibleColumns on Overview phones", async () => {
    installMatchMediaMock(true);
    const cards = { [coin.id]: { ...reportCards[coin.id], mint: { score: 90, posture: "bounded-admin" } } };
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} reportCards={cards} toolbarVariant="figmaOverview" onTogglePinnedStablecoin={vi.fn()} initialVisibleColumns={[...ALL_DESKTOP_COLS]} />);
    const risk = await screen.findByLabelText("Mobile risk summary");
    expect(risk.classList.contains("flex-wrap")).toBe(true);
    expect(risk.textContent).toContain("Mint 90");
    expect(risk.closest("a")).toBeNull();
    expect(risk.closest("table")?.style.minWidth).toBe("");
    for (const value of ["$1.0000", "$100.00M"]) expect(screen.getByText(value).closest("tr")).toBe(risk.closest("tr"));
    expect(screen.getByRole("button", { name: "Star USDT" }).className).toContain("size-11");
    expect(screen.queryByText(/^(Blacklist|Peg Score|Backing)$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sort by Price" }));
    expect(screen.getByText("Price").closest("th")?.getAttribute("aria-sort")).toBe("descending");
    expect(screen.getByRole("button", { name: "Sort by MC" })).toBeTruthy();
  });

  it("renders the unified StablecoinOverviewSkeleton when Overview is loading", () => {
    const { container } = render(<StablecoinTable data={undefined} isLoading activeFilters={[]} toolbarVariant="figmaOverview" />);
    const shell = screen.getByTestId("stablecoin-overview-loading-table");
    expect([screen.getByTestId("stablecoin-overview-skeleton"), shell.className, shell.getAttribute("data-sticky-mode"), container.querySelectorAll("tbody tr").length])
      .toEqual([expect.anything(), expect.stringContaining("pharos-table-shell"), "page", 20]);
  });

  it("moves the keyboard row cursor across paginated directory rows", async () => {
    const { container } = render(<StablecoinTable data={[coin, usdc]} isLoading={false} activeFilters={[]} />);
    screen.getByRole("link", { name: /View Tether \(USDT\) details/i }).focus();
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => {
      const rows = Array.from(container.querySelectorAll("tbody tr"));
      expect(rows[1]?.getAttribute("data-cursor")).toBe("true");
    });
  });

  it("renders Grade and Mint Score column tooltips without V10 version prefixes", () => {
    setCols(["name", "grade", "mintAuthority"]);
    render(<StablecoinTable data={[coin]} isLoading={false} activeFilters={[]} />);
    const grade = screen.getByRole("columnheader", { name: /Grade/ }).getAttribute("title");
    const mint = screen.getByRole("columnheader", { name: /Mint Score/ }).getAttribute("title");
    expect([grade, mint]).toEqual([expect.stringContaining("Safety Score across Backing"), expect.stringContaining("Safety Score mint-control component")]);
    expect(grade).not.toContain("V10");
    expect(mint).not.toContain("V10");
  });
});
