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
  QueryFreshnessNotices: vi.fn(), ScreenerTable: vi.fn<(p: TableProps) => void>(), useDexLiquidityTable: vi.fn(),
  useHydrated: vi.fn(), usePegSummary: vi.fn(), useRedemptionBackstops: vi.fn(), useReportCardsV9: vi.fn(),
  useStablecoins: vi.fn(), useStressSignals: vi.fn(), useYieldRankingsSummary: vi.fn(), useCoinStates: vi.fn(),
  TableExportMenu: vi.fn<(p: ExportProps) => void>(),
}));

vi.mock("@/components/query-freshness-notices", () => ({ QueryFreshnessNotices: (p: { hasData: boolean; queries: Array<{ preset?: string }>; error?: unknown }) => { mocks.QueryFreshnessNotices(p); return <div data-testid="freshness-notices" />; } }));
vi.mock("@/components/screener/screener-table", () => ({ ScreenerTable: (p: TableProps) => { mocks.ScreenerTable(p); return <div data-testid="screener-table" />; } }));
vi.mock("@/components/table-export-menu", () => ({ TableExportMenu: (p: ExportProps) => { mocks.TableExportMenu(p); return <div data-testid="table-export-menu" />; } }));
vi.mock("@/hooks/use-stablecoins", () => ({ useStablecoins: mocks.useStablecoins }));
vi.mock("@/hooks/api-hooks", () => ({
  useDexLiquidityTable: mocks.useDexLiquidityTable, usePegSummary: mocks.usePegSummary, useRedemptionBackstops: mocks.useRedemptionBackstops,
  useReportCardsV9Table: mocks.useReportCardsV9, useStressSignals: mocks.useStressSignals, useYieldRankingsSummary: mocks.useYieldRankingsSummary,
}));
vi.mock("@/hooks/use-coin-states", () => ({ useCoinStates: mocks.useCoinStates }));
vi.mock("@/hooks/use-hydrated", () => ({ useHydrated: mocks.useHydrated }));

const refetch = () => Promise.resolve({});
const qr = <T,>(data: T, dataUpdatedAt = 1_700_000_000, { isLoading = false, omitLoading, error = null, meta = null }: { isLoading?: boolean; omitLoading?: boolean; error?: Error | null; meta?: { updatedAt: number } | null } = {}) =>
  ({ data, ...(omitLoading ? {} : { isLoading }), error, dataUpdatedAt, meta, refetch });
const offline = () => qr(undefined, 0, { error: new Error("offline") });
const setUrl = (q = "") => history.replaceState(null, "", "/screener/?" + q);
const mockList = (updatedAt?: number) => mocks.useStablecoins.mockReturnValue(qr({ peggedAssets: [makeStablecoin()] }, updatedAt));
const exportProps = () => mocks.TableExportMenu.mock.lastCall![0];
const tableProps = () => mocks.ScreenerTable.mock.lastCall![0];
const cell = (h: string, row: ScreenerRow) => exportProps().columns.find((c) => c.header === h)!.accessor(row, 0);
const expectEmpty = (dataState: string, disabled: boolean) => { expect(tableProps()).toMatchObject({ dataState, rows: [] }); expect(exportProps()).toMatchObject({ disabled, data: [] }); };

function setDefaults() {
  mocks.useHydrated.mockReturnValue(true);
  mocks.useCoinStates.mockReturnValue({ byId: new Map(), liveReady: false });
  setUrl();
  mocks.useStablecoins.mockReturnValue(qr(undefined, 0));
  mocks.usePegSummary.mockReturnValue(qr({ coins: [{ id: "usdc-circle", currentDeviationBps: 0, worstDeviationBps: 0 }] }, 1_700_000_000, { omitLoading: true }));
  mocks.useReportCardsV9.mockReturnValue(qr(makeReportCardsV9Response({ cards: [] })));
  mocks.useStressSignals.mockReturnValue(qr({ signals: { "usdc-circle": { score: 12 } } }));
  mocks.useDexLiquidityTable.mockReturnValue(qr({ "usdc-circle": { liquidityScore: 80 } }, 1_700_000_000, { omitLoading: true }));
  mocks.useRedemptionBackstops.mockReturnValue(qr(undefined, 0));
  mocks.useYieldRankingsSummary.mockReturnValue(qr(undefined, 0));
}

describe("ScreenerClient freshness notices", () => {
  beforeEach(() => { vi.clearAllMocks(); setDefaults(); });

  it("renders Screener | Guided Picker switch, persists search/sort, and keeps fixed footprint", () => {
    const view = render(<ScreenerClient />);
    const sw = render(<ScreenerModeSwitch active="screener" />);
    expect([sw.getByRole("link", { name: "Screener" }).getAttribute("aria-current"), sw.getByRole("link", { name: "Guided Picker" }).getAttribute("aria-current")]).toEqual(["page", null]);
    expect(sw.getByRole("link", { name: "Screener" }).getAttribute("href")).toMatch(/^\/screener\/?$/);
    expect(sw.getByRole("link", { name: "Guided Picker" }).getAttribute("href")).toMatch(/^\/screener\/picker\/?$/);

    expect(view.getByRole("region", { name: "Data table" }).contains(view.getByTestId("freshness-notices"))).toBe(true);
    expect(exportProps()).toMatchObject({ triggerClassName: "min-w-24" });
    const unavail = view.getByText("Screener counts unavailable.");
    expect([unavail.classList.contains("min-h-12"), unavail.classList.contains("lg:min-h-8"), unavail.parentElement?.parentElement?.classList.contains("grid")]).toEqual([true, true, true]);

    mocks.useStablecoins.mockReturnValue(qr(undefined, 0, { isLoading: true }));
    view.rerender(<ScreenerClient />);
    expect(view.getByText("Loading screener inputs…").classList.contains("min-h-12")).toBe(true);
    expect(exportProps()).toMatchObject({ triggerLabel: "Loading", triggerClassName: "min-w-24", disabled: true });

    mockList();
    view.rerender(<ScreenerClient />);
    const ready = view.getByText(/screenable coins/).closest("p");
    expect([ready?.classList.contains("min-h-12"), ready?.classList.contains("lg:min-h-8")]).toEqual([true, true]);
    expect(exportProps()).toMatchObject({ triggerLabel: "Export", triggerClassName: "min-w-24", disabled: false });

    vi.useFakeTimers();
    fireEvent.change(view.getByLabelText(/Search stablecoins by name or ticker/i), { target: { value: "usdc-circle" } });
    expect(location.search).toBe("");
    act(() => vi.advanceTimersByTime(300));
    vi.useRealTimers();
    expect(location.search).toBe("?q=usdc-circle");
    const t = tableProps();
    expect(t.rows.map((e) => e.id)).toEqual(["usdc-circle"]);
    act(() => t.sort.toggleSort("supply"));
    expect([location.search, t.selectedIds, typeof t.onToggleSelect]).toEqual(["?q=usdc-circle&sort=supply", [], "function"]);
  });

  it("carries coin states and DEWS band into rows, exports all sorted rows, filters archetypes, and projects blacklistable labels", () => {
    mockList();
    mocks.useStressSignals.mockReturnValue({ ...mocks.useStressSignals(), data: { signals: { "usdc-circle": { score: 44, band: "ALERT" } } } });
    const depeg = { kind: "depeg", deviationBps: -900, ddrTier: null, ddrMethodologyVersion: null } as const;
    mocks.useCoinStates.mockReturnValue({ byId: new Map([["usdc-circle", [depeg]]]), liveReady: true });
    setUrl("states=depeg&ref=test");
    const view = render(<ScreenerClient />);
    expect(tableProps().rows).toMatchObject([{ id: "usdc-circle", states: [depeg], dewsBand: "ALERT", dewsScore: 44 }]);
    const chip = view.getByRole("button", { name: "Remove State · Depeg" });
    expect(chip.closest(".hidden")).toBeNull();
    fireEvent.click(chip);
    expect(location.search).toBe("?ref=test");

    setUrl();
    view.rerender(<ScreenerClient />);
    const t = tableProps(), ex = exportProps();
    expect(ex.data.length).toBeGreaterThan(50);
    expect([ex.data === t.rows, ex.data.at(-1)?.id === t.rows.at(-1)?.id]).toEqual([true, true]);
    const label = (id: string) => cell("blacklistable", ex.data.find((x) => x.id === id)!);
    expect([label("steakusdt-steakhouse"), label("usdc-circle"), label("susdt-spark"), label("usdu-unitas")]).toEqual(["Upstream", "Yes", "Possible", "No"]);

    setUrl("mechanisms=rwa-credit-fund");
    view.rerender(<ScreenerClient />);
    expect(tableProps().rows.map((x) => x.id)).toEqual(expect.arrayContaining(["syrupusdc-maple", "syrupusdg-maple"]));
    expect(tableProps().rows.every((x) => x.mechanism === "rwa-credit-fund")).toBe(true);
  });

  it.each([true, false])("withholds counts and export without primary data (loading=%s)", (isLoading) => {
    mocks.useStablecoins.mockReturnValue({ data: undefined, isLoading, error: isLoading ? null : new Error("Offline"), dataUpdatedAt: 0, meta: null, refetch });
    const view = render(<ScreenerClient />);
    expect(view.queryByText(/screenable coins/)).toBeNull();
    expect(view.getByText(isLoading ? "Loading screener inputs…" : "Screener counts unavailable.")).toBeTruthy();
    expectEmpty(isLoading ? "loading" : "unavailable", true);
  });

  it("keeps retained rows after refresh failure and requires available publication for score predicates", () => {
    mocks.usePegSummary.mockReturnValue(qr({ coins: [] }));
    mocks.useStablecoins.mockReturnValue({
      data: { peggedAssets: [makeStablecoin({ price: 0.8, currentPeg: { currentDeviationBps: -2000, pegReference: null, pegReferenceUnavailable: false, currentPriceUnavailable: false, primaryTrust: "unusable", dexPriceCheck: null } })] },
      isLoading: false, error: new Error("Offline"), dataUpdatedAt: 1_700_000_000, meta: null, refetch,
    });
    const v0 = render(<ScreenerClient />);
    expect(tableProps().dataState).toBe("ready");
    expect(tableProps().rows.find((x) => x.id === "usdc-circle")).toMatchObject({ liquidityScore: 80, currentDeviationBps: -2000, worstDeviationBps: null });
    expect(exportProps().disabled).toBe(false);
    v0.unmount();

    const specs = [
      ["report", "safetyScoreMin=100", mocks.useReportCardsV9, makeReportCardsV9Response({ cards: [] })],
      ["dews", "dewsMin=100", mocks.useStressSignals, { signals: {} }],
      ["peg", "pegScoreMin=100", mocks.usePegSummary, { coins: [] }],
      ["liquidity", "liquidityScoreMin=100", mocks.useDexLiquidityTable, {}],
    ] as const;
    for (const [, query, hook, empty] of specs) {
      setDefaults();
      mockList();
      setUrl(query);
      hook.mockReturnValue(qr(undefined, 0, { isLoading: true }));
      const view = render(<ScreenerClient />);
      expect(view.getByText("Loading screener inputs…")).toBeTruthy();
      expectEmpty("loading", true);
      hook.mockReturnValue(offline());
      view.rerender(<ScreenerClient />);
      expect(view.getByText("Screener counts unavailable.")).toBeTruthy();
      expectEmpty("unavailable", true);
      hook.mockReturnValue(qr(empty));
      view.rerender(<ScreenerClient />);
      expectEmpty("ready", false);
      hook.mockReturnValue(qr(empty, 1_700_000_000, { error: new Error("refresh failed") }));
      view.rerender(<ScreenerClient />);
      expect([tableProps().dataState, exportProps().disabled]).toEqual(["ready", false]);
      view.unmount();
    }
  });

  it("handles mint NR admission, irrelevant offline feeds, inadmissible publications, and freshness gate", () => {
    mockList(1);
    setUrl("mintAuthorityScores=nr");
    mocks.useReportCardsV9.mockReturnValue(offline());
    const view = render(<ScreenerClient />);
    expect(exportProps()).toMatchObject({ disabled: true, data: [] });
    mocks.useReportCardsV9.mockReturnValue(qr(makeReportCardsV9Response({ cards: [] }), 1));
    view.rerender(<ScreenerClient />);
    expect(exportProps().disabled).toBe(false);
    expect(exportProps().data.length).toBeGreaterThan(0);
    expect(exportProps().data.every((x) => x.mintAuthorityScoreBand === "nr")).toBe(true);

    mocks.useReportCardsV9.mockReturnValue(qr({ cards: [] }, 1));
    view.rerender(<ScreenerClient />);
    expectEmpty("unavailable", true);
    view.unmount();

    for (const q of ["lifecycle=active", "coins=usdc-circle&safetyScoreMin=100&dewsMin=100&pegScoreMin=100&liquidityScoreMin=100"]) {
      setDefaults();
      mockList(1);
      setUrl(q);
      for (const h of [mocks.useReportCardsV9, mocks.useStressSignals, mocks.usePegSummary, mocks.useDexLiquidityTable]) h.mockReturnValue(offline());
      const v = render(<ScreenerClient />);
      expect([tableProps().dataState, exportProps().disabled]).toEqual(["ready", false]);
      if (q.startsWith("coins=")) expect(exportProps().data.map((x) => x.id)).toEqual(["usdc-circle"]);
      v.unmount();
    }

    setDefaults();
    const err = new Error("stablecoin list unavailable");
    mocks.useStablecoins.mockReturnValue(qr(undefined, 0, { error: err }));
    render(<ScreenerClient />);
    const fp = mocks.QueryFreshnessNotices.mock.lastCall![0] as { hasData: boolean; queries: Array<{ preset?: string; hasData?: boolean }>; error?: unknown };
    expect([fp.hasData, fp.error]).toEqual([false, err]);
    for (const preset of ["pegSummary", "stressSignals", "dexLiquidity"]) expect(fp.queries.some((q) => q.preset === preset && q.hasData)).toBe(true);
  });

  it("exports mixed producer generations, unknown mint band, and methodology labels cleanly", () => {
    const feeds = [
      { hook: mocks.useStablecoins, data: { peggedAssets: [makeStablecoin()] }, updatedAt: 1_700_000_100 },
      { hook: mocks.usePegSummary, data: { coins: [] }, updatedAt: 1_700_000_000 },
      { hook: mocks.useReportCardsV9, data: makeReportCardsV9Response({ cards: [] }), updatedAt: 1_700_000_200 },
      { hook: mocks.useStressSignals, data: { signals: {} }, updatedAt: 1_700_000_300 },
      { hook: mocks.useDexLiquidityTable, data: {}, updatedAt: 1_700_000_400 },
    ];
    for (const f of feeds) f.hook.mockReturnValue(qr(f.data, 1_900_000_000_000, { meta: { updatedAt: f.updatedAt } }));
    const view = render(<ScreenerClient />);
    const expected = { stablecoins: "2023-11-14T22:15:00.000Z", "peg-summary": "2023-11-14T22:13:20.000Z", "report-cards": "2023-11-14T22:16:40.000Z", "stress-signals": "2023-11-14T22:18:20.000Z", "dex-liquidity": "2023-11-14T22:20:00.000Z" };
    expect(exportProps()).toMatchObject({ asOfISO: "2023-11-14T22:13:20.000Z", sourceGenerations: expected });
    expect(exportProps().methodologyLabel).toContain("safety-score v9.0");
    expect(exportProps().methodologyLabel).not.toContain("safety-score 9.0");

    for (const f of feeds) f.hook.mockReturnValue(qr(f.data, 1_950_000_000_000, { meta: { updatedAt: f.updatedAt } }));
    view.rerender(<ScreenerClient />);
    expect(exportProps()).toMatchObject({ asOfISO: "2023-11-14T22:13:20.000Z", sourceGenerations: expected });

    mocks.useYieldRankingsSummary.mockReturnValue(qr({ rankings: [] }, 0, { meta: { updatedAt: 60 } }));
    view.rerender(<ScreenerClient />);
    expect(exportProps()).toMatchObject({ asOfISO: "1970-01-01T00:01:00.000Z", sourceGenerations: { "yield-rankings": "1970-01-01T00:01:00.000Z" } });
    mocks.useRedemptionBackstops.mockReturnValue(qr({ coins: {} }));
    view.rerender(<ScreenerClient />);
    expect(exportProps()).toMatchObject({ asOfISO: "unknown", sourceGenerations: { "redemption-backstops": null } });

    mocks.useReportCardsV9.mockReturnValue(qr(feeds[2].data, 1_950_000_000_000));
    view.rerender(<ScreenerClient />);
    expect(exportProps()).toMatchObject({ asOfISO: "unknown", sourceGenerations: { ...expected, "report-cards": null }, disabled: false });

    mocks.useReportCardsV9.mockReturnValue(offline());
    view.rerender(<ScreenerClient />);
    const p = exportProps();
    expect([p.disabled, p.data.every((x) => x.mintAuthorityScoreBand === null), cell("mint_authority_score_band", p.data[0]), escapeCsvField(cell("mint_authority_score_band", p.data[0]))]).toEqual([false, true, null, ""]);
    expect(p.methodologyLabel).toContain("safety-score columns unavailable this run");
    expect(p.methodologyLabel).not.toMatch(/safety-score v9\b/);
  });

  it("projects V9 post-cap score, technical null grades, partial causes, and supply edge cases", () => {
    const bindingCap = { kind: "parent", limit: 61, source: "parent" as const, reason: "The required parent limits the published score.", binding: true };
    const response = makeReportCardsV9Response({
      cards: [makeV9Card({
        id: "usdc-circle", score: 61, grade: "C+", qualityScore: 88, pegAdjustedScore: 88, pillars: makeV9Pillars({ backing: 86, exit: 88, control: 90 }),
        caps: [bindingCap], bindingCap,
        dependencies: { serial: [{ upstreamAssetId: "required-parent", score: 61, blocked: false, ratingStatus: "rated", partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: [] }], basket: [], cycleBlocked: false, reasonCodes: [] },
        evidence: { level: "insufficient", freshness: "stale", reasons: [] },
      })],
    });
    mockList();
    mocks.useReportCardsV9.mockReturnValue(qr(response));
    const view = render(<ScreenerClient />);
    const row = tableProps().rows.find((c) => c.id === "usdc-circle");
    expect(row).toEqual(expect.objectContaining({ safetyGrade: "C+", safetyScore: 61, safetyBackingScore: 86, safetyExitScore: 88, safetyControlScore: 90, safetyEvidence: "insufficient", safetyWeakestPillar: "backing", safetyWeakestScore: 86, safetyBindingCapReason: bindingCap.reason }));
    expect(cell("safety_evidence", exportProps().data.find((c) => c.id === "usdc-circle")!)).toBe("insufficient");

    mocks.useReportCardsV9.mockReturnValue(qr(makeReportCardsV9Response({ cards: [makeReportCardsV9PipelineGapCard("control", "A", { id: "usdc-circle" }), makeReportCardsV9PartialCard("exit", "B", { id: "usdt-tether", score: 75 })] })));
    view.rerender(<ScreenerClient />);
    const gap = exportProps().data.find((x) => x.id === "usdc-circle")!, partial = exportProps().data.find((x) => x.id === "usdt-tether")!;
    expect(gap).toMatchObject({ safetyGrade: null, safetyScore: null, ratingStatus: "pipeline-gap", safetyEvidence: "pipeline-gap" });
    expect(partial).toMatchObject({ safetyGrade: "B+", safetyScore: 75, safetyExitScore: null, ratingStatus: "rated" });
    expect([cell("safety_grade", gap), cell("safety_score", gap), cell("safety_exit", partial), cell("safety_rating_status", gap), cell("safety_gap_causes", gap), cell("safety_gap_causes", partial), exportProps().data.find((x) => x.id === "dai-makerdao")?.safetyEvidence])
      .toEqual(["", "", "", "pipeline-gap", "pipeline unavailable (A)", "public data awaiting curation (B)", null]);

    mocks.useStablecoins.mockReturnValue(qr({
      peggedAssets: [makeStablecoin({ circulating: { peggedUSD: 0 }, circulatingPrevMonth: { peggedUSD: 100 } }), makeStablecoin({ id: "usdt-tether", circulating: {} }), makeStablecoin({ id: "dai-makerdao", circulating: { peggedUSD: Number.NaN } }), makeStablecoin({ id: "usds-sky", circulating: { peggedUSD: 500 }, circulatingPrevMonth: { peggedUSD: 0 } })],
    }, Date.parse("2026-05-16T06:00:00.000Z")));
    setUrl("supplyMax=1000");
    view.rerender(<ScreenerClient />);
    expect(Object.fromEntries(exportProps().data.map((x) => [x.id, cell("supply_usd", x)]))).toEqual({ "usdc-circle": 0, "usds-sky": 500 });
    expect([exportProps().data.find((x) => x.id === "usdc-circle")?.supplyChange30d, exportProps().data.find((x) => x.id === "usds-sky")?.supplyChange30d, exportProps().asOfISO]).toEqual([-100, null, "unknown"]);

    setUrl();
    mocks.useStablecoins.mockReturnValue(qr({ peggedAssets: [makeStablecoin({ id: "usdt-tether", circulating: {} })] }));
    view.rerender(<ScreenerClient />);
    const u = exportProps().data.find((x) => x.id === "usdt-tether")!;
    expect([u.supplyUsd, cell("supply_usd", u)]).toEqual([null, ""]);
  });

  it("excludes tokenized funds by default, hints hidden matches, and gates lazy yield/redemption export queries", () => {
    mocks.useStablecoins.mockReturnValue(qr({ peggedAssets: [makeStablecoin({ id: "usdc-circle" }), makeStablecoin({ id: "buidl-blackrock", name: "BUIDL", symbol: "BUIDL" })] }));
    mocks.useReportCardsV9.mockReturnValue(qr(makeReportCardsV9Response({ cards: [makeV9Card({ id: "usdc-circle", grade: "A+", score: 87 }), makeV9Card({ id: "buidl-blackrock", grade: "NR", score: null, ratingStatus: "not-rated" })] })));
    const view = render(<ScreenerClient />);
    expect([tableProps().rows.some((x) => x.id === "usdc-circle"), tableProps().rows.some((x) => x.id === "buidl-blackrock")]).toEqual([true, false]);

    const cols = (r: ScreenerRow) => ["yield_apy_30d", "pys_score", "redemption_route_family"].map((k) => cell(k, r));
    expect([mocks.useYieldRankingsSummary.mock.lastCall?.[0], mocks.useRedemptionBackstops.mock.lastCall?.[0], cols(exportProps().data[0]!)]).toEqual([{ enabled: false }, { enabled: false }, ["not-loaded", "not-loaded", "not-loaded"]]);
    mocks.useYieldRankingsSummary.mockReturnValue(offline());
    mocks.useRedemptionBackstops.mockReturnValue(offline());
    act(() => exportProps().onOpenChange?.(true));
    expect([mocks.useYieldRankingsSummary.mock.lastCall?.[0], mocks.useRedemptionBackstops.mock.lastCall?.[0], cols(exportProps().data[0]!)]).toEqual([{ enabled: true }, { enabled: true }, ["unavailable", "unavailable", "unavailable"]]);

    act(() => setUrl("q=buidl"));
    view.rerender(<ScreenerClient />);
    expect([tableProps().rows.length, tableProps().hiddenFundMatchCount, typeof tableProps().onIncludeFunds]).toEqual([0, 1, "function"]);
    act(() => tableProps().onIncludeFunds?.());
    expect(location.search).toContain("includeFunds=true");
    view.rerender(<ScreenerClient />);
    const buidl = tableProps().rows.find((x) => x.id === "buidl-blackrock");
    expect([buidl?.isTokenizedFund, buidl?.safetyGrade]).toEqual([true, null]);
  });
});
