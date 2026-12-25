// @vitest-environment jsdom

import { act, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import { makeReportCardsV9Response, makeV9Card, makeV9Pillars } from "@/test/fixtures/safety-score-v9";
import { makeReportCardsV9PartialCard, makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import type { ScreenerRow } from "@/lib/screener-filters";
import type { TableExportMenuProps } from "@/components/table-export-menu";
import type { ScreenerTable } from "@/components/screener/screener-table";
import { escapeCsvField } from "@shared/lib/csv";

import { ScreenerClient } from "./client";
import { ScreenerModeSwitch } from "@/components/screener/screener-mode-switch";

type TableProps = React.ComponentProps<typeof ScreenerTable>;
type ExportProps = TableExportMenuProps<ScreenerRow>;

const mocks = vi.hoisted(() => ({
  QueryFreshnessNotices: vi.fn(),
  ScreenerTable: vi.fn<(props: TableProps) => void>(),
  useDexLiquidityTable: vi.fn(),
  useHydrated: vi.fn(),
  usePegSummary: vi.fn(),
  useRedemptionBackstops: vi.fn(),
  useReportCardsV9: vi.fn(),
  useStablecoins: vi.fn(),
  useStressSignals: vi.fn(),
  useYieldRankingsSummary: vi.fn(),
  useCoinStates: vi.fn(),
  TableExportMenu: vi.fn<(props: ExportProps) => void>(),
}));

vi.mock("@/components/query-freshness-notices", () => ({
  QueryFreshnessNotices: (props: { hasData: boolean; queries: Array<{ preset?: string }>; error?: unknown }) => {
    mocks.QueryFreshnessNotices(props);
    return <div data-testid="freshness-notices" />;
  },
}));

vi.mock("@/components/screener/screener-table", () => ({
  ScreenerTable: (props: TableProps) => {
    mocks.ScreenerTable(props);
    return <div data-testid="screener-table" />;
  },
}));

vi.mock("@/components/table-export-menu", () => ({
  TableExportMenu: (props: ExportProps) => {
    mocks.TableExportMenu(props);
    return <div data-testid="table-export-menu" />;
  },
}));

vi.mock("@/hooks/use-stablecoins", () => ({
  useStablecoins: mocks.useStablecoins,
}));

vi.mock("@/hooks/api-hooks", () => ({
  useDexLiquidityTable: mocks.useDexLiquidityTable,
  usePegSummary: mocks.usePegSummary,
  useRedemptionBackstops: mocks.useRedemptionBackstops,
  useReportCardsV9Table: mocks.useReportCardsV9,
  useStressSignals: mocks.useStressSignals,
  useYieldRankingsSummary: mocks.useYieldRankingsSummary,
}));

vi.mock("@/hooks/use-coin-states", () => ({
  useCoinStates: mocks.useCoinStates,
}));

vi.mock("@/hooks/use-hydrated", () => ({
  useHydrated: mocks.useHydrated,
}));

function refetch() {
  return Promise.resolve({});
}

function queryResult<T>(
  data: T,
  dataUpdatedAt = 1_700_000_000,
  { isLoading = false, omitLoading, error = null, meta = null }: {
    isLoading?: boolean; omitLoading?: boolean; error?: Error | null; meta?: { updatedAt: number } | null;
  } = {},
) {
  return { data, ...(omitLoading ? {} : { isLoading }), error, dataUpdatedAt, meta, refetch };
}

const offlineQuery = () => queryResult(undefined, 0, { error: new Error("offline") });

const setUrlFilters = (q = "") => history.replaceState(null, "", "/screener/?" + q);

const mockStablecoinList = (updatedAt?: number) =>
  mocks.useStablecoins.mockReturnValue(queryResult({ peggedAssets: [makeStablecoin()] }, updatedAt));

function setDefaultMocks() {
  mocks.useHydrated.mockReturnValue(true);
  mocks.useCoinStates.mockReturnValue({ byId: new Map(), liveReady: false });
  setUrlFilters();
  mocks.useStablecoins.mockReturnValue(queryResult(undefined, 0));
  mocks.usePegSummary.mockReturnValue(queryResult({
    coins: [{ id: "usdc-circle", currentDeviationBps: 0, worstDeviationBps: 0 }],
  }, 1_700_000_000, { omitLoading: true }));
  mocks.useReportCardsV9.mockReturnValue(queryResult(makeReportCardsV9Response({ cards: [] })));
  mocks.useStressSignals.mockReturnValue(queryResult({ signals: { "usdc-circle": { score: 12 } } }));
  mocks.useDexLiquidityTable.mockReturnValue(queryResult({ "usdc-circle": { liquidityScore: 80 } }, 1_700_000_000, { omitLoading: true }));
  mocks.useRedemptionBackstops.mockReturnValue(queryResult(undefined, 0));
  mocks.useYieldRankingsSummary.mockReturnValue(queryResult(undefined, 0));
}

const exportProps = () => mocks.TableExportMenu.mock.lastCall![0];
const tableProps = () => mocks.ScreenerTable.mock.lastCall![0];

function cell(header: string, row: ScreenerRow) {
  return exportProps().columns.find((column) => column.header === header)!.accessor(row, 0);
}

function getFreshnessProps() {
  expect(mocks.QueryFreshnessNotices).toHaveBeenCalledTimes(1);
  return mocks.QueryFreshnessNotices.mock.calls[0]?.[0] as {
    hasData: boolean;
    queries: Array<{ preset?: string; hasData?: boolean }>;
    error?: unknown;
  };
}

function expectEmptyTable(dataState: string, disabled: boolean) {
  expect(tableProps()).toMatchObject({ dataState, rows: [] });
  expect(exportProps()).toMatchObject({ disabled, data: [] });
}

describe("ScreenerClient freshness notices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultMocks();
  });

  it("renders the segmented Screener | Guided Picker header switch without a separate callout banner", () => {
    render(<ScreenerClient />);

    const modeSwitch = render(<ScreenerModeSwitch active="screener" />);
    const screenerLink = modeSwitch.getByRole("link", { name: "Screener" });
    const pickerLink = modeSwitch.getByRole("link", { name: "Guided Picker" });
    expect(screenerLink.getAttribute("href")).toMatch(/^\/screener\/?$/);
    expect(screenerLink.getAttribute("aria-current")).toBe("page");
    expect(pickerLink.getAttribute("href")).toMatch(/^\/screener\/picker\/?$/);
    expect(pickerLink.getAttribute("aria-current")).toBeNull();
  });

  it("persists search and sort alongside batch actions", () => {
    mockStablecoinList();
    vi.useFakeTimers();
    const view = render(<ScreenerClient />);
    fireEvent.change(view.getByLabelText(/Search stablecoins by name or ticker/i), {
      target: { value: "usdc-circle" },
    });
    expect(location.search).toBe("");
    act(() => vi.advanceTimersByTime(300));
    vi.useRealTimers();
    expect(location.search).toBe("?q=usdc-circle");
    const table = tableProps();
    expect(table.rows.map((entry) => entry.id)).toEqual(["usdc-circle"]);
    act(() => table.sort.toggleSort("supply"));
    expect(location.search).toBe("?q=usdc-circle&sort=supply");
    expect(table.selectedIds).toEqual([]);
    expect(typeof table.onToggleSelect).toBe("function");
  });

  it("keeps counts and export controls at a fixed footprint across loading and ready states", () => {
    const view = render(<ScreenerClient />);
    expect(view.getByRole("region", { name: "Data table" }).contains(view.getByTestId("freshness-notices"))).toBe(true);
    expect(exportProps()).toMatchObject({ triggerClassName: "min-w-24" });
    const unavailableCount = view.getByText("Screener counts unavailable.");
    expect(unavailableCount.classList.contains("min-h-12")).toBe(true);
    expect(unavailableCount.classList.contains("lg:min-h-8")).toBe(true);
    expect(unavailableCount.parentElement?.parentElement?.classList.contains("grid")).toBe(true);

    mocks.useStablecoins.mockReturnValue(queryResult(undefined, 0, { isLoading: true }));
    view.rerender(<ScreenerClient />);
    expect(view.getByText("Loading screener inputs…").classList.contains("min-h-12")).toBe(true);
    expect(exportProps()).toMatchObject({
      triggerLabel: "Loading", triggerClassName: "min-w-24", disabled: true,
    });

    mockStablecoinList();
    view.rerender(<ScreenerClient />);
    const readyCount = view.getByText(/screenable coins/).closest("p");
    expect(readyCount?.classList.contains("min-h-12")).toBe(true);
    expect(readyCount?.classList.contains("lg:min-h-8")).toBe(true);
    expect(exportProps()).toMatchObject({
      triggerLabel: "Export", triggerClassName: "min-w-24", disabled: false,
    });
  });

  it("carries coin states and the DEWS band into rows and filters on the state", () => {
    mockStablecoinList();
    mocks.useStressSignals.mockReturnValue({ ...mocks.useStressSignals(), data: { signals: { "usdc-circle": { score: 44, band: "ALERT" } } } });
    const depeg = { kind: "depeg", deviationBps: -900, ddrTier: null, ddrMethodologyVersion: null } as const;
    mocks.useCoinStates.mockReturnValue({ byId: new Map([["usdc-circle", [depeg]]]), liveReady: true });
    setUrlFilters("states=depeg&ref=test");
    const view = render(<ScreenerClient />);
    expect(tableProps().rows).toMatchObject([{ id: "usdc-circle", states: [depeg], dewsBand: "ALERT", dewsScore: 44 }]);
    const chip = view.getByRole("button", { name: "Remove State · Depeg" });
    expect(chip.closest(".hidden")).toBeNull();
    fireEvent.click(chip);
    expect(location.search).toBe("?ref=test");
  });

  it("exports every filtered sorted row, independently of the table's displayed page", () => {
    mockStablecoinList();
    render(<ScreenerClient />);
    const table = tableProps();
    const exported = exportProps();
    expect(exported.data.length).toBeGreaterThan(50);
    expect(exported.data).toBe(table.rows);
    expect(exported.data.map((row) => row.id)).toEqual(table.rows.map((row) => row.id));
    expect(exported.data.at(-1)?.id).toBe(table.rows.at(-1)?.id);
  });

  it("filters mechanisms by each list entry's build-resolved archetype, override variants included", () => {
    mockStablecoinList();
    setUrlFilters("mechanisms=rwa-credit-fund");
    render(<ScreenerClient />);
    const rows = tableProps().rows;
    expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining(["syrupusdc-maple", "syrupusdg-maple"]));
    expect(rows.every((row) => row.mechanism === "rwa-credit-fund")).toBe(true);
  });

  it("exports the reviewed blacklistable label, inherited upstream exposure included", () => {
    mockStablecoinList();
    render(<ScreenerClient />);
    const label = (id: string) => cell("blacklistable", exportProps().data.find((row) => row.id === id)!);

    expect(label("steakusdt-steakhouse")).toBe("Upstream");
    expect(label("usdc-circle")).toBe("Yes");
    expect(label("susdt-spark")).toBe("Possible");
    expect(label("usdu-unitas")).toBe("No");
  });


  it.each([true, false])("withholds counts and export without primary data (loading=%s)", (isLoading) => {
    mocks.useStablecoins.mockReturnValue({
      data: undefined, isLoading, error: isLoading ? null : new Error("Offline"),
      dataUpdatedAt: 0, meta: null, refetch,
    });
    const view = render(<ScreenerClient />);
    expect(view.queryByText(/screenable coins/)).toBeNull();
    expect(view.getByText(isLoading ? "Loading screener inputs…" : "Screener counts unavailable.")).toBeTruthy();
    expect(tableProps().dataState).toBe(isLoading ? "loading" : "unavailable");
    expect(exportProps()).toMatchObject({ data: [], disabled: true });
  });

  it("keeps retained rows and their current deviation after refresh failure", () => {
    mocks.usePegSummary.mockReturnValue(queryResult({ coins: [] }));
    mocks.useStablecoins.mockReturnValue({
      data: { peggedAssets: [makeStablecoin({ price: 0.8, currentPeg: {
        currentDeviationBps: -2000, pegReference: null, pegReferenceUnavailable: false,
        currentPriceUnavailable: false, primaryTrust: "unusable", dexPriceCheck: null,
      } })] }, isLoading: false, error: new Error("Offline"),
      dataUpdatedAt: 1_700_000_000, meta: null, refetch,
    });
    render(<ScreenerClient />);
    const table = tableProps();
    expect(table.dataState).toBe("ready");
    const row = table.rows.find((row) => row.id === "usdc-circle");
    expect(row).toMatchObject({ liquidityScore: 80, currentDeviationBps: -2000, worstDeviationBps: null });
    expect(exportProps().disabled).toBe(false);
  });

  it.each([
    ["report", "safetyScoreMin=100"],
    ["dews", "dewsMin=100"],
    ["peg", "pegScoreMin=100"],
    ["liquidity", "liquidityScoreMin=100"],
  ] as const)("requires an available %s publication before establishing zero matches", (source, query) => {
    mockStablecoinList();
    setUrlFilters(query);
    const hook = {
      report: mocks.useReportCardsV9, dews: mocks.useStressSignals,
      peg: mocks.usePegSummary, liquidity: mocks.useDexLiquidityTable,
    }[source]!;
    const empty = {
      report: makeReportCardsV9Response({ cards: [] }), dews: { signals: {} },
      peg: { coins: [] }, liquidity: {},
    }[source];
    hook.mockReturnValue(queryResult(undefined, 0, { isLoading: true }));
    const view = render(<ScreenerClient />);
    expect(view.getByText("Loading screener inputs…")).toBeTruthy();
    expectEmptyTable("loading", true);

    hook.mockReturnValue(offlineQuery());
    view.rerender(<ScreenerClient />);
    expect(view.getByText("Screener counts unavailable.")).toBeTruthy();
    expect(view.queryByText(/screenable coins/)).toBeNull();
    expectEmptyTable("unavailable", true);

    hook.mockReturnValue(queryResult(empty));
    view.rerender(<ScreenerClient />);
    expectEmptyTable("ready", false);
    expect(view.queryByText("Screener counts unavailable.")).toBeNull();

    hook.mockReturnValue(queryResult(empty, 1_700_000_000, { error: new Error("refresh failed") }));
    view.rerender(<ScreenerClient />);
    expect(tableProps().dataState).toBe("ready");
    expect(exportProps().disabled).toBe(false);
  });

  it("does not turn a missing report feed into mint NR, but admits NR from an available empty publication", () => {
    mockStablecoinList(1);
    setUrlFilters("mintAuthorityScores=nr");
    mocks.useReportCardsV9.mockReturnValue(offlineQuery());
    const view = render(<ScreenerClient />);
    expect(exportProps()).toMatchObject({ disabled: true, data: [] });
    mocks.useReportCardsV9.mockReturnValue(queryResult(makeReportCardsV9Response({ cards: [] }), 1));
    view.rerender(<ScreenerClient />);
    expect(exportProps().disabled).toBe(false);
    expect(exportProps().data.length).toBeGreaterThan(0);
    expect(exportProps().data.every((row) => row.mintAuthorityScoreBand === "nr")).toBe(true);
  });

  it.each(["lifecycle=active", "coins=usdc-circle&safetyScoreMin=100&dewsMin=100&pegScoreMin=100&liquidityScoreMin=100"])(
    "ignores unavailable feeds irrelevant to the admitted predicates: %s", (query) => {
      mockStablecoinList(1);
      setUrlFilters(query);
      for (const hook of [mocks.useReportCardsV9, mocks.useStressSignals, mocks.usePegSummary, mocks.useDexLiquidityTable]) {
        hook.mockReturnValue(offlineQuery());
      }
      render(<ScreenerClient />);
      expect(tableProps().dataState).toBe("ready");
      expect(exportProps().disabled).toBe(false);
      if (query.startsWith("coins=")) expect(exportProps().data.map((row) => row.id)).toEqual(["usdc-circle"]);
    },
  );

  it("exports mixed producer generations unchanged across later browser receipts and preserves unknown clocks", () => {
    const feeds = [
      { hook: mocks.useStablecoins, data: { peggedAssets: [makeStablecoin()] }, updatedAt: 1_700_000_100 },
      { hook: mocks.usePegSummary, data: { coins: [] }, updatedAt: 1_700_000_000 },
      { hook: mocks.useReportCardsV9, data: makeReportCardsV9Response({ cards: [] }), updatedAt: 1_700_000_200 },
      { hook: mocks.useStressSignals, data: { signals: {} }, updatedAt: 1_700_000_300 },
      { hook: mocks.useDexLiquidityTable, data: {}, updatedAt: 1_700_000_400 },
    ];
    for (const feed of feeds) feed.hook.mockReturnValue(queryResult(feed.data, 1_900_000_000_000, { meta: { updatedAt: feed.updatedAt } }));
    const view = render(<ScreenerClient />);
    const expected = {
      stablecoins: "2023-11-14T22:15:00.000Z",
      "peg-summary": "2023-11-14T22:13:20.000Z",
      "report-cards": "2023-11-14T22:16:40.000Z",
      "stress-signals": "2023-11-14T22:18:20.000Z",
      "dex-liquidity": "2023-11-14T22:20:00.000Z",
    };
    expect(exportProps()).toMatchObject({
      asOfISO: "2023-11-14T22:13:20.000Z", sourceGenerations: expected,
    });
    for (const feed of feeds) feed.hook.mockReturnValue(queryResult(feed.data, 1_950_000_000_000, { meta: { updatedAt: feed.updatedAt } }));
    view.rerender(<ScreenerClient />);
    expect(exportProps()).toMatchObject({
      asOfISO: "2023-11-14T22:13:20.000Z", sourceGenerations: expected,
    });
    mocks.useReportCardsV9.mockReturnValue(queryResult(feeds[2].data, 1_950_000_000_000));
    view.rerender(<ScreenerClient />);
    expect(exportProps()).toMatchObject({
      asOfISO: "unknown", sourceGenerations: { ...expected, "report-cards": null }, disabled: false,
    });
  });

  it("exports an unknown mint band, not NR, when the report-card publication is unavailable", () => {
    mockStablecoinList(1);
    mocks.useReportCardsV9.mockReturnValue(offlineQuery());
    render(<ScreenerClient />);
    const props = exportProps();

    expect(props.disabled).toBe(false);
    expect(props.data.length).toBeGreaterThan(0);
    expect(props.data.every((row) => row.mintAuthorityScoreBand === null)).toBe(true);
    const band = cell("mint_authority_score_band", props.data[0]);
    expect(band).toBeNull();
    expect(escapeCsvField(band)).toBe("");
  });

  it("stamps the export with the admitted publication's prefixed methodology label", () => {
    mockStablecoinList(1);
    render(<ScreenerClient />);
    const props = exportProps();

    expect(props.methodologyLabel).toContain("safety-score v9.0");
    expect(props.methodologyLabel).not.toContain("safety-score 9.0");
  });

  it("does not claim a methodology for safety columns this run did not read", () => {
    mockStablecoinList(1);
    mocks.useReportCardsV9.mockReturnValue(offlineQuery());
    render(<ScreenerClient />);
    const props = exportProps();

    expect(props.methodologyLabel).toContain("safety-score columns unavailable this run");
    expect(props.methodologyLabel).not.toMatch(/safety-score v9\b/);
  });

  it("keeps an inadmissible report publication unavailable rather than treating it as issuer NR", () => {
    mockStablecoinList(1);
    setUrlFilters("mintAuthorityScores=nr");
    mocks.useReportCardsV9.mockReturnValue(queryResult({ cards: [] }, 1));
    render(<ScreenerClient />);
    expectEmptyTable("unavailable", true);
  });
  it("keeps the global data gate tied to the primary stablecoin rows", () => {
    const stablecoinsError = new Error("stablecoin list unavailable");
    mocks.useStablecoins.mockReturnValue(queryResult(undefined, 0, { error: stablecoinsError }));

    render(<ScreenerClient />);

    const props = getFreshnessProps();
    expect(props.hasData).toBe(false);
    expect(props.error).toBe(stablecoinsError);
    expect(props.queries.some((query) => query.preset === "pegSummary" && query.hasData)).toBe(true);
    expect(props.queries.some((query) => query.preset === "stressSignals" && query.hasData)).toBe(true);
    expect(props.queries.some((query) => query.preset === "dexLiquidity" && query.hasData)).toBe(true);
  });

  it("projects the V9 score into the screener row, not the legacy weighted-pillar mean", () => {
    const bindingCap = {
      kind: "parent",
      limit: 61,
      source: "parent" as const,
      reason: "The required parent limits the published score.",
      binding: true,
    };
    // The legacy weighted-pillar mean (qualityScore 88) and the V9 post-cap
    // published score (61) diverge; the screener row must carry the V9 one.
    const response = makeReportCardsV9Response({
      cards: [
        makeV9Card({
          id: "usdc-circle",
          score: 61,
          grade: "C+",
          qualityScore: 88,
          pegAdjustedScore: 88,
          pillars: makeV9Pillars({ backing: 86, exit: 88, control: 90 }),
          caps: [bindingCap],
          bindingCap,
          dependencies: {
            serial: [{ upstreamAssetId: "required-parent", score: 61, blocked: false, ratingStatus: "rated", partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: [] }],
            basket: [], cycleBlocked: false, reasonCodes: [],
          },
          evidence: { level: "insufficient", freshness: "stale", reasons: [] },
        }),
      ],
    });

    mockStablecoinList();
    mocks.useReportCardsV9.mockReturnValue(queryResult(response));

    render(<ScreenerClient />);

    const props = mocks.ScreenerTable.mock.calls[0][0];
    const row = props.rows.find((candidate) => candidate.id === "usdc-circle");
    expect(row).toEqual(expect.objectContaining({
      safetyGrade: "C+",
      safetyScore: 61,
      safetyBackingScore: 86,
      safetyExitScore: 88,
      safetyControlScore: 90,
      safetyEvidence: "insufficient",
      safetyWeakestPillar: "backing",
      safetyWeakestScore: 86,
      safetyBindingCapReason: bindingCap.reason,
    }));
    const exported = exportProps();
    const exportedRow = exported.data.find((candidate) => candidate.id === "usdc-circle")!;
    expect(cell("safety_evidence", exportedRow)).toBe("insufficient");
  });
  it("preserves technical null grades, excluded pillars and causes in rows and exports", () => {
    const response = makeReportCardsV9Response({ cards: [
      makeReportCardsV9PipelineGapCard("control", "A", { id: "usdc-circle" }),
      makeReportCardsV9PartialCard("exit", "B", { id: "usdt-tether", score: 75 }),
    ] });
    mocks.useReportCardsV9.mockReturnValue(queryResult(response));
    mockStablecoinList();
    render(<ScreenerClient />);
    const props = exportProps();
    const gap = props.data.find(row => row.id === "usdc-circle")!;
    const partial = props.data.find(row => row.id === "usdt-tether")!;
    expect(gap).toMatchObject({ safetyGrade: null, safetyScore: null, ratingStatus: "pipeline-gap", safetyEvidence: "pipeline-gap" });
    expect(partial).toMatchObject({ safetyGrade: "B+", safetyScore: 75, safetyExitScore: null, ratingStatus: "rated" });
    expect(cell("safety_grade", gap)).toBe("");
    expect(cell("safety_score", gap)).toBe("");
    expect(cell("safety_exit", partial)).toBe("");
    expect(cell("safety_rating_status", gap)).toBe("pipeline-gap");
    expect(cell("safety_gap_causes", gap)).toBe("pipeline unavailable (A)");
    expect(cell("safety_gap_causes", partial)).toBe("public data awaiting curation (B)");
    expect(props.data.find(row => row.id === "dai-makerdao")?.safetyEvidence).toBeNull();
  });

  it("keeps missing, empty and invalid supply unavailable through rows, filters and exports while keeping explicit zero", () => {
    const sourceUpdatedAt = Date.parse("2026-05-16T06:00:00.000Z");
    mocks.useStablecoins.mockReturnValue(queryResult({
        peggedAssets: [
          makeStablecoin({ circulating: { peggedUSD: 0 }, circulatingPrevMonth: { peggedUSD: 100 } }),
          makeStablecoin({ id: "usdt-tether", circulating: {} }),
          makeStablecoin({ id: "dai-makerdao", circulating: { peggedUSD: Number.NaN } }),
          makeStablecoin({ id: "usds-sky", circulating: { peggedUSD: 500 }, circulatingPrevMonth: { peggedUSD: 0 } }),
        ],
      }, sourceUpdatedAt));
    setUrlFilters("supplyMax=1000");

    render(<ScreenerClient />);

    const props = exportProps();
    const exported = Object.fromEntries(props.data.map((row) => [row.id, cell("supply_usd", row)]));

    expect(props.data.find(row => row.id === "usdc-circle")?.supplyChange30d).toBe(-100);
    expect(props.data.find(row => row.id === "usds-sky")?.supplyChange30d).toBeNull();
    expect(exported).toEqual({ "usdc-circle": 0, "usds-sky": 500 });
    expect(props.asOfISO).toBe("unknown");
  });

  it("exports unknown supply as an empty cell when no supply filter is active", () => {
    mocks.useStablecoins.mockReturnValue(queryResult({ peggedAssets: [makeStablecoin({ id: "usdt-tether", circulating: {} })] }));

    render(<ScreenerClient />);

    const props = exportProps();
    const row = props.data.find((candidate) => candidate.id === "usdt-tether");

    expect(row?.supplyUsd).toBeNull();
    expect(cell("supply_usd", row!)).toBe("");
  });

  it("excludes tokenized funds by default, hints when hidden funds match search, and suppresses fund grades when included", () => {
    mocks.useStablecoins.mockReturnValue(queryResult({
        peggedAssets: [
          makeStablecoin({ id: "usdc-circle" }),
          makeStablecoin({ id: "buidl-blackrock", name: "BUIDL", symbol: "BUIDL" }),
        ],
      }));
    mocks.useReportCardsV9.mockReturnValue(queryResult(makeReportCardsV9Response({
        cards: [
          makeV9Card({ id: "usdc-circle", grade: "A+", score: 87 }),
          makeV9Card({ id: "buidl-blackrock", grade: "NR", score: null, ratingStatus: "not-rated" }),
        ],
      })));

    const view = render(<ScreenerClient />);
    const defaultRows = tableProps().rows;
    expect(defaultRows.some((row) => row.id === "usdc-circle")).toBe(true);
    expect(defaultRows.some((row) => row.id === "buidl-blackrock")).toBe(false);

    act(() => setUrlFilters("q=buidl"));
    view.rerender(<ScreenerClient />);
    const emptyCall = tableProps();
    expect(emptyCall.rows).toHaveLength(0);
    expect(emptyCall.hiddenFundMatchCount).toBe(1);
    expect(typeof emptyCall.onIncludeFunds).toBe("function");
    act(() => emptyCall.onIncludeFunds?.());
    expect(location.search).toContain("includeFunds=true");
    view.rerender(<ScreenerClient />);
    const withFundsRows = tableProps().rows;
    const buidl = withFundsRows.find((row) => row.id === "buidl-blackrock");
    expect(buidl).toBeDefined();
    expect(buidl?.isTokenizedFund).toBe(true);
    expect(buidl?.safetyGrade).toBeNull();
  });

  it("gates lazy yield/redemption queries and marks unloaded/failed CSV cells", () => {
    mockStablecoinList();
    render(<ScreenerClient />);
    const cols = (r: ScreenerRow) => ["yield_apy_30d", "pys_score", "redemption_route_family"].map((k) => cell(k, r));
    const row = exportProps().data[0]!;
    expect([mocks.useYieldRankingsSummary.mock.lastCall?.[0], mocks.useRedemptionBackstops.mock.lastCall?.[0], cols(row)]).toEqual([{ enabled: false }, { enabled: false }, ["not-loaded", "not-loaded", "not-loaded"]]);
    mocks.useYieldRankingsSummary.mockReturnValue(offlineQuery());
    mocks.useRedemptionBackstops.mockReturnValue(offlineQuery());
    act(() => exportProps().onOpenChange?.(true));
    expect([mocks.useYieldRankingsSummary.mock.lastCall?.[0], mocks.useRedemptionBackstops.mock.lastCall?.[0], cols(row)]).toEqual([{ enabled: true }, { enabled: true }, ["unavailable", "unavailable", "unavailable"]]);
  });
});
