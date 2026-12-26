// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { act, fireEvent, renderHook, render as rtlRender, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScreenerTable } from "@/components/screener/screener-table";
import { PEG_SCORE_HEADER_TITLE } from "@/lib/definitions";
import { cleanupFrontendTest, renderWithQueryClient } from "@/test-utils/frontend";
import { SCREENER_FILTER_DEFAULTS, type ScreenerFilters, type ScreenerRow, type ScreenerSortKey } from "@/lib/screener-filters";
import type { DataTableSortControls } from "@/components/data-table-shell";
import { ScreenerToolbar } from "@/components/screener/screener-toolbar";
import { hydrateScreenerCrossDomainIndex } from "@/lib/screener-cross-domain";
import { useJustEntered } from "@/hooks/use-just-entered";

const render = (ui: React.ReactNode) => renderWithQueryClient(ui, new QueryClient());

const row: ScreenerRow = {
  id: "usdt-tether",
  name: "Tether",
  symbol: "USDT",
  lifecycle: "active",
  mechanism: null,
  type: "centralized",
  peg: "USD",
  supplyUsd: 100_000_000,
  supplyChange30d: -5, worstDeviationBps: -203, currentDeviationBps: 1,
  pegScore: 98,
  dewsScore: 12,
  liquidityScore: 86,
  safetyGrade: "B+",
  safetyScore: 82,
  ratingStatus: "rated",
  partialEvidence: null,
  safetyBackingScore: 78,
  safetyExitScore: 86,
  safetyControlScore: 42,
  safetyEvidence: "adequate",
  safetyWeakestPillar: "control",
  safetyWeakestScore: 42,
  safetyBindingCapReason: null,
  custodyModel: "institutional-regulated",
  blacklistable: "yes",
  mintAuthority: "issuer-or-backend-mint",
  mintAuthorityScore: 42,
  mintAuthorityScoreBand: "concentrated",
  mintAuthorityScoreLabel: "42/100",
  mintAuthorityScoreBandLabel: "Concentrated",
  mintAuthorityScoreBadgeClassName: "border-orange-500/30 bg-orange-500/10 text-orange-700 dark:text-orange-400",
  mintAuthorityScoreDetail: "Mint Authority Score: 42/100 (Concentrated).",
};

const secondRow: ScreenerRow = {
  ...row,
  id: "usdc-circle",
  name: "USD Coin",
  symbol: "USDC",
  safetyGrade: "NR",
  safetyScore: null,
};

function makeSort(
  overrides: Partial<DataTableSortControls<ScreenerSortKey>> = {},
): DataTableSortControls<ScreenerSortKey> {
  return {
    sortKey: "safetyScore",
    sortDirection: "desc",
    toggleSort: vi.fn(),
    getAriaSortValue: () => "none",
    ...overrides,
  };
}

function tableView(rows: ScreenerRow[], props: Partial<React.ComponentProps<typeof ScreenerTable>> = {}) {
  return <ScreenerTable rows={rows} dataState="ready" hasActiveFilters={false} sort={makeSort()} {...props} />;
}

const desktopTable = () => within(screen.getByTestId("stablecoin-screener-table"));

describe("ScreenerTable responsive @container layout", () => {
  afterEach(cleanupFrontendTest);

  it("server-renders both CSS @container responsive views without a JS hydration pending bounce", () => {
    const client = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>{tableView([row])}</QueryClientProvider>,
    );

    expect(html).toContain("@container");
    expect(html).toContain("stablecoin-screener-mobile");
    expect(html).toContain("stablecoin-screener-table");
    expect(html).toContain('data-sticky-mode="page"');
    expect(html).not.toContain("stablecoin-screener-layout-pending");
  });

  it("renders the mobile card view with compact score facts and mobile sort controls", () => {
    const toggleSort = vi.fn();
    render(tableView([row], { sort: makeSort({ toggleSort }) }));

    const mobile = within(screen.getByTestId("stablecoin-screener-mobile"));
    expect(mobile.getByText("Sort results")).toBeTruthy();
    expect(mobile.getByText("USDT")).toBeTruthy();
    expect(mobile.getAllByText(/Peg/).length).toBeGreaterThan(0);
    expect(mobile.getAllByText(/DEWS/).length).toBeGreaterThan(0);
    expect(mobile.getAllByText(/Liq/).length).toBeGreaterThan(0);
    expect(mobile.getAllByText("Adequate").length).toBeGreaterThan(0);
    expect(mobile.getByText("Mint authority")).toBeTruthy();
    expect(mobile.getByRole("link", { name: /Open Safety Score waterfall for USDT/i })).toBeTruthy();

    fireEvent.click(mobile.getByRole("button", { name: "Supply" }));
    expect(toggleSort).toHaveBeenCalledWith("supply");
  });
});

describe("ScreenerTable desktop table and batch selection tray", () => {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

  afterEach(() => {
    cleanupFrontendTest();
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  });

  it.each([
    { cause: "C" as const, score: 35, reason: "undisclosed by issuer" },
    { cause: "U" as const, score: 50, reason: "unresolved" },
  ])("renders $cause priced unknowns with cause-specific text", ({ cause, score, reason }) => {
    const partial: ScreenerRow = {
      ...row,
      partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["exit"], causes: [] },
      pillars: {
        backing: { score: 78 },
        exit: { score: null, aggregationDisposition: "unavailable", pricedUnknown: { cause, score } },
        control: { score: 42 },
      },
    };
    render(tableView([partial]));
    const table = screen.getByTestId("stablecoin-screener-table");
    expect(table.textContent).toContain(`Exit ${reason} (assumed ${score})`);
    expect(table.textContent).not.toContain("pipeline gap");
  });

  it("leads the row with its state and names the DEWS band", () => {
    const critical = { kind: "critical", notice: { type: "danger", title: "Chain halted" } } as const;
    render(tableView([{ ...row, dewsScore: 44, dewsBand: "ALERT", states: [critical] }]));
    const table = screen.getByTestId("stablecoin-screener-table");
    expect(table.querySelector('[data-coin-state="critical"]')?.textContent).toContain("Critical notice");
    expect(within(table).getByText("Alert")).toBeTruthy();
  });

  it("strips V10 prefixes, labels Peg Score properly, and keeps NR badge nowrap", () => {
    render(tableView([row, secondRow]));

    const table = desktopTable();
    expect(table.getByText("Safety Profile")).toBeTruthy();
    expect(table.queryByText(/V10/)).toBeNull();
    expect(table.getByLabelText("Safety grade B+, score 82")).toBeTruthy();
    const nrBadge = table.getByLabelText("Safety grade NR");
    expect(nrBadge.className).toContain("whitespace-nowrap");

    const title = table.getByText("Peg Score").closest("th")?.getAttribute("title");
    expect(title).toBe(PEG_SCORE_HEADER_TITLE);
    expect(title).not.toMatch(/over 30 days/i);
  });

  it("renders Insufficient evidence instead of downgrading it to Limited", () => {
    render(tableView([{ ...row, safetyEvidence: "insufficient" }]));
    const table = desktopTable();
    expect(table.getAllByText("Insufficient").length).toBeGreaterThan(0);
    expect(table.queryByText("Limited")).toBeNull();
  });

  it("names signed readings and separates unknown from zero in both layouts", () => {
    const zero = { ...secondRow, worstDeviationBps: null, currentDeviationBps: 0, supplyChange30d: 0 };
    const missing = { ...row, id: "missing", currentDeviationBps: null, supplyChange30d: null };
    render(tableView([row, zero, missing]));
    for (const id of ["stablecoin-screener-table", "stablecoin-screener-mobile"]) {
      const view = within(screen.getByTestId(id));
      expect(view.getAllByText("Worst").map(dt => dt.nextElementSibling?.textContent)).toEqual(["-203 bps", "—", "-203 bps"]);
      expect(view.getAllByText("Current").map(dt => dt.nextElementSibling?.textContent)).toEqual(["+1 bps", "+0 bps", "—"]);
      expect(view.getAllByText("30d").map(el => el.textContent)).toEqual(["30d -5.00%", "30d 0.00%", "30d —"]);
    }
  });

  it("selects rows via checkboxes and exposes Compare, Model in Portfolio, and Copy link in the batch tray", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    render(tableView([row, secondRow]));

    expect(screen.queryByTestId("screener-batch-tray")).toBeNull();

    const table = desktopTable();
    fireEvent.click(table.getByRole("checkbox", { name: "Select Tether (USDT)" }));
    fireEvent.click(table.getByRole("checkbox", { name: "Select USD Coin (USDC)" }));

    const tray = within(screen.getByTestId("screener-batch-tray"));
    expect(tray.getByText("2 selected")).toBeTruthy();

    const compareLink = tray.getByRole("link", { name: /Compare \(2\)/i });
    expect(compareLink.getAttribute("href")).toMatch(/^\/compare\/?\?coins=usdt-tether,usdc-circle$/);

    const portfolioLink = tray.getByRole("link", { name: /Model in Portfolio/i });
    expect(portfolioLink.getAttribute("href")).toMatch(/^\/portfolio\/?\?coins=usdt-tether,usdc-circle$/);

    fireEvent.click(tray.getByRole("button", { name: /Copy link/i }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("/screener/?coins=usdt-tether,usdc-circle"));

    fireEvent.click(tray.getByRole("button", { name: "Clear batch selection" }));
    expect(screen.queryByTestId("screener-batch-tray")).toBeNull();
  });

  it("discloses the 8-coin cap on Copy link and uses short mechanism labels with full title tooltips", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const tenRows = Array.from({ length: 10 }, (_, index) => ({
      ...row,
      id: `coin-${index}`,
      name: `Coin ${index}`,
      symbol: `C${index}`,
      mechanism: index === 0 ? ("fiat-cash" as const) : null,
    }));

    render(tableView(tenRows, { selectedIds: tenRows.map((entry) => entry.id) }));

    const table = desktopTable();
    const mechanismCell = table.getByText("Custodial Cash").closest("td");
    expect(mechanismCell?.getAttribute("title")).toBe("Custodial Cash and Cash-Equivalents");

    const tray = within(screen.getByTestId("screener-batch-tray"));
    expect(tray.getByRole("link", { name: "Compare (5)" })).toBeTruthy();
    const copyButton = tray.getByRole("button", { name: "Copy link (8)" });
    expect(copyButton.getAttribute("title")).toBe("Copies a link to the first 8 selected stablecoins");
    fireEvent.click(copyButton);
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("/screener/?coins=coin-0,coin-1,coin-2,coin-3,coin-4,coin-5,coin-6,coin-7"),
    );
    expect(writeText).not.toHaveBeenCalledWith(expect.stringContaining("coin-8"));
  });
});

describe("ScreenerTable pagination", () => {
  afterEach(cleanupFrontendTest);

  const rows = Array.from({ length: 55 }, (_, index) => ({
    ...row,
    id: `coin-${index}`,
    name: `Coin ${index}`,
    symbol: `COIN${index}`,
  }));

  it("bounds each view to 50 rows per page and discloses the full matched count", () => {
    const { rerender } = render(tableView(rows));

    const desktop = desktopTable();
    const mobile = within(screen.getByTestId("stablecoin-screener-mobile"));

    expect(desktop.getByText("Coin 0")).toBeTruthy();
    expect(desktop.getByText("Coin 49")).toBeTruthy();
    expect(desktop.queryByText("Coin 50")).toBeNull();
    expect(desktop.getAllByRole("row")).toHaveLength(51);
    expect(desktop.getByText(/Showing/).textContent).toBe("Showing 1–50 of 55 stablecoins");
    expect(mobile.getByText(/Showing/).textContent).toBe("Showing 1–50 of 55 stablecoins");

    fireEvent.click(desktop.getByRole("button", { name: "Go to next page" }));
    expect(desktop.getByText("Coin 50")).toBeTruthy();
    expect(desktop.getByText("Coin 54")).toBeTruthy();
    expect(desktop.queryByText("Coin 0")).toBeNull();
    expect(desktop.getByText(/Showing/).textContent).toBe("Showing 51–55 of 55 stablecoins");
    expect(desktop.getByRole("button", { name: "Go to next page" }).hasAttribute("disabled")).toBe(true);

    rerender(tableView(rows.slice(0, 2), { hasActiveFilters: true }));
    expect(desktop.getByText("Coin 0")).toBeTruthy();
    expect(desktop.getByText(/Showing/).textContent).toBe("Showing 1–2 of 2 stablecoins");
  });

  it("separates loading, settled failure and valid empty counts across both responsive views", () => {
    const view = render(tableView([], { dataState: "loading" }));
    const desktop = desktopTable();
    expect(desktop.getByText("Loading results…")).toBeTruthy();
    expect(desktop.queryByText(/Showing/)).toBeNull();

    view.rerender(tableView([], { dataState: "unavailable" }));
    expect(desktop.getByText("Result counts unavailable.")).toBeTruthy();
    expect(desktop.getByText(/Screener inputs unavailable/)).toBeTruthy();
    expect(desktop.queryByText(/Loading/)).toBeNull();

    view.rerender(tableView([], { hasActiveFilters: true }));
    expect(desktop.getByText(/Showing/).textContent).toBe("Showing 0–0 of 0 stablecoins");
    expect(desktop.getByText("No stablecoins match these filters.")).toBeTruthy();
  });

  it("leaves Enter activation to pager and sorting buttons instead of opening the cursor coin", () => {
    const toggleSort = vi.fn();
    render(tableView(rows, { sort: makeSort({ toggleSort }) }));
    const desktop = desktopTable();
    expect(desktop.getByText("Coin 0")).toBeTruthy();
    const opened = vi.fn((event: Event) => event.preventDefault());
    document.querySelectorAll("[data-screener-open]").forEach((link) => link.addEventListener("click", opened));

    const next = desktop.getByRole("button", { name: "Go to next page" });
    next.focus();
    expect(fireEvent.keyDown(next, { key: "Enter" })).toBe(true);
    expect(opened).not.toHaveBeenCalled();
    fireEvent.click(next);
    expect(desktop.getByText("Coin 50")).toBeTruthy();

    const previous = desktop.getByRole("button", { name: "Go to previous page" });
    previous.focus();
    expect(fireEvent.keyDown(previous, { key: "Enter" })).toBe(true);
    fireEvent.click(previous);
    expect(desktop.getByText("Coin 0")).toBeTruthy();

    const supply = desktop.getByRole("button", { name: "Sort by Supply" });
    supply.focus();
    expect(fireEvent.keyDown(supply, { key: "Enter" })).toBe(true);
    fireEvent.click(supply);
    expect(toggleSort).toHaveBeenCalledWith("supply");
    expect(opened).not.toHaveBeenCalled();
  });

  it("renders Not graded for tokenized funds and surfaces an Include tokenized funds empty-state hint", () => {
    const fundRow: ScreenerRow = {
      ...row,
      id: "buidl-blackrock",
      name: "BlackRock BUIDL",
      symbol: "BUIDL",
      isTokenizedFund: true,
      safetyGrade: null,
      safetyScore: null,
      ratingStatus: "not-rated",
      safetyBackingScore: null,
      safetyExitScore: null,
      safetyControlScore: null,
      safetyEvidence: null,
      safetyWeakestPillar: null,
      safetyWeakestScore: null,
    };
    const { rerender } = render(tableView([fundRow]));
    const desktop = desktopTable();
    const mobile = within(screen.getByTestId("stablecoin-screener-mobile"));
    expect(desktop.getByText("Not graded")).toBeTruthy();
    expect(mobile.getByText("Not graded")).toBeTruthy();
    expect(desktop.getByText("Tokenized fund")).toBeTruthy();
    expect(desktop.queryByText("Safety Score is not rated.")).toBeNull();
    expect(desktop.queryByLabelText("Safety grade NR")).toBeNull();

    const onIncludeFunds = vi.fn();
    rerender(tableView([], { hasActiveFilters: true, hiddenFundMatchCount: 2, onIncludeFunds }));
    expect(desktop.getByText("2 tokenized funds match these filters and are currently hidden.")).toBeTruthy();
    fireEvent.click(desktop.getByRole("button", { name: "Include tokenized funds (2)" }));
    expect(onIncludeFunds).toHaveBeenCalledOnce();
  });
});

function renderToolbar(
  filters: Partial<ScreenerFilters> = {},
  crossDomainIndex?: React.ComponentProps<typeof ScreenerToolbar>["crossDomainIndex"],
) {
  const onChange = vi.fn();
  const onSearchChange = vi.fn();
  rtlRender(
    <ScreenerToolbar
      filters={{ ...SCREENER_FILTER_DEFAULTS, ...filters }}
      crossDomainIndex={crossDomainIndex}
      onSearchChange={onSearchChange}
      matchingRows={1}
      totalRows={1}
      dataState="ready"
      onChange={onChange}
      onReset={vi.fn()}
    />,
  );
  return { onChange, onSearchChange };
}

function setFloor(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(`${label} greater than or equal to`), {
    target: { value },
  });
}

describe("useJustEntered", () => {
  afterEach(cleanupFrontendTest);

  it.each<[string, string[], string[], number]>([
    ["removal", [], [], 250],
    ["unrelated array identity change", ["A"], ["A"], 150],
    ["new addition", ["A", "B"], ["B"], 250],
  ])("bounds chip entrance after %s", (_, next, expected, remaining) => {
    vi.useFakeTimers();
    const { result, rerender, unmount } = renderHook(({ values }) => useJustEntered(values), {
      initialProps: { values: [] as string[] },
    });
    expect([...result.current]).toEqual([]);
    rerender({ values: ["A"] });
    expect([...result.current]).toEqual(["A"]);
    act(() => vi.advanceTimersByTime(100));
    rerender({ values: next });
    act(() => vi.advanceTimersByTime(remaining - 1));
    expect([...result.current]).toEqual(expected);
    act(() => vi.advanceTimersByTime(1));
    expect([...result.current]).toEqual([]);
    rerender({ values: ["C"] });
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("ScreenerToolbar primary bar and collapsible All filters drawer", () => {
  it("defaults the All filters drawer to collapsed on both desktop and mobile and reveals controls on click", () => {
    const { onChange, onSearchChange } = renderToolbar({ coins: ["usdc-circle"], dewsMax: 0 });

    const toggle = screen.getByRole("button", { name: /All filters \(1 active\)/i });
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.classList.contains("hidden")).toBe(true);
    expect(screen.getByText(/Removing the last coin applies the saved filters/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove Coin · usdc-circle" }));
    expect(onChange).toHaveBeenCalledWith({ ...SCREENER_FILTER_DEFAULTS, dewsMax: 0 });
    expect(screen.getByRole("link", { name: "View 1 result" }).getAttribute("href")).toBe("#data");

    const searchInput = screen.getByLabelText(/Search stablecoins by name or ticker/i);
    expect(searchInput.getAttribute("placeholder")).toBe("Search coin...");
    fireEvent.change(searchInput, {
      target: { value: "usdc" },
    });
    expect(onSearchChange).toHaveBeenCalledWith("usdc");

    fireEvent.click(screen.getByRole("button", { name: "Unfreezable" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ blacklistable: ["no"] }));

    fireEvent.click(screen.getByRole("button", { name: /Include tokenized funds/i }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ includeFunds: true }));

    fireEvent.click(toggle);
    expect(panel.classList.contains("hidden")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Depeg" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ states: ["depeg"] }));
    expect(screen.getByRole("button", { name: "DEWS Alert+" }).getAttribute("title")).toBe("DEWS Alert or worse");
  });

  it("wires primary quick selects for Grade, Mechanism, Peg, and Supply and uses crisp reader-facing labels", () => {
    const { onChange } = renderToolbar();

    fireEvent.change(screen.getByLabelText("Filter by safety grade tier"), { target: { value: "A" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ safetyGrades: ["A+", "A", "A-"] }));

    fireEvent.change(screen.getByLabelText("Filter by peg currency"), { target: { value: "EUR" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ pegs: ["EUR"] }));

    fireEvent.change(screen.getByLabelText("Filter by minimum supply"), { target: { value: "1000000000" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ supplyMin: 1_000_000_000 }));

    // Verify duplicate "V10 Mint Component" and "PegScore" are fixed, and V10 is stripped.
    expect(screen.queryByText(/V10/)).toBeNull();
    expect(screen.queryByText("PegScore")).toBeNull();
    expect(screen.getByText("Peg Score")).toBeTruthy();
    expect(screen.getByText("Mint Control")).toBeTruthy();
    expect(screen.getByText("Mint Control posture")).toBeTruthy();
    expect(screen.getByText("Safety evidence")).toBeTruthy();
    const nrButtons = screen.getAllByRole("button", { name: "NR" });
    expect(nrButtons.length).toBeGreaterThanOrEqual(1);
    expect(nrButtons.every((button) => button.className.includes("whitespace-nowrap"))).toBe(true);
  });

  it("renders human-readable display names and separate profile links on applied entity, custodian, and infra chips", () => {
    const crossDomainIndex = hydrateScreenerCrossDomainIndex({
      byCoinId: {},
      entityOptions: [{ value: "anchorage-digital-bank-na", label: "Anchorage Digital Bank, N.A.", count: 3 }],
      custodianOptions: [{ value: "bny-mellon-na", label: "BNY Mellon", count: 5 }],
      infraOptions: [{ value: "morpho", label: "Morpho", count: 8 }],
      chainOptions: [],
      entityLabels: {
        "anchorage-digital-bank-na": "Anchorage Digital Bank, N.A.",
        "bny-mellon-na": "BNY Mellon",
        morpho: "Morpho",
      },
    });
    const { onChange } = renderToolbar(
      {
        entities: ["anchorage-digital-bank-na", "unknown-entity-slug"],
        custodians: ["bny-mellon-na"],
        infra: ["morpho"],
      },
      crossDomainIndex,
    );

    const activeGroup = screen.getByRole("group", { name: "Active filters" });
    expect(within(activeGroup).getByText("Entity · Anchorage Digital Bank, N.A.")).toBeTruthy();
    expect(within(activeGroup).getByText("Custodian · BNY Mellon")).toBeTruthy();
    expect(within(activeGroup).getByText("Infra rail · Morpho")).toBeTruthy();

    for (const [name, pattern] of [
      ["View Anchorage Digital Bank, N.A. entity profile", /^\/entities\/anchorage-digital-bank-na\/?$/],
      ["View BNY Mellon entity profile", /^\/entities\/bny-mellon-na\/?$/],
      ["View Morpho entity profile", /^\/entities\/morpho\/?$/],
    ] as const) {
      const link = within(activeGroup).getByRole("link", { name });
      expect(link.getAttribute("href")).toMatch(pattern);
      expect(link.closest("button")).toBeNull();
    }
    expect(within(activeGroup).queryByRole("link", { name: /unknown-entity-slug/ })).toBeNull();

    fireEvent.click(within(activeGroup).getByRole("button", { name: "Remove Custodian · BNY Mellon" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ custodians: [] }));
  });
});

describe("ScreenerToolbar floor/ceiling guard", () => {
  it("clears a URL-carried DEWS ceiling when the visible DEWS floor passes it", () => {
    const { onChange } = renderToolbar({ dewsMax: 40 });

    setFloor("DEWS Stress", "60");

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ dewsMin: 60, dewsMax: 100 }));
  });

  it("clears a URL-carried supply ceiling when the visible supply floor passes it", () => {
    const { onChange } = renderToolbar({ supplyMax: 1_000_000 });

    setFloor("Supply (USD)", "2000000");

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ supplyMin: 2_000_000, supplyMax: 0 }));
  });

  it("keeps a non-default ceiling the floor does not cross", () => {
    const { onChange } = renderToolbar({ dewsMax: 40, supplyMax: 5_000_000 });

    fireEvent.click(screen.getByRole("button", { name: "Remove Supply ≤ $5,000,000" }));
    expect(onChange).toHaveBeenCalledWith({ ...SCREENER_FILTER_DEFAULTS, dewsMax: 40 });
    setFloor("DEWS Stress", "20");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ dewsMax: 40 }));

    setFloor("Supply (USD)", "1000000");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ supplyMax: 5_000_000 }));
  });
});
