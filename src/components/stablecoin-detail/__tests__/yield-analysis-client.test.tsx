// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import YieldAnalysisClient, { YieldCoinWorkbench } from "@/components/stablecoin-detail/yield-analysis-client";
import { makeDeliveryOnlyYieldResponse, makeYieldDetailRanking, makeYieldDetailResponse } from "@/components/__tests__/yield-detail.test-support";
import type { StablecoinStaticMeta } from "@/lib/stablecoin-static-meta";
import { formatChartDate } from "@shared/lib/format";
import type { YieldHistoryPoint } from "@shared/types/yield-evidence-schemas";
import type { YieldRanking, YieldRankingsResponse } from "@shared/types/yield";

const { useYieldRankingsMock, useYieldHistoryMock, replaceParamsMock, loadClientStablecoinDetailMock } = vi.hoisted(() => ({
  useYieldRankingsMock: vi.fn(),
  useYieldHistoryMock: vi.fn(),
  replaceParamsMock: vi.fn(),
  loadClientStablecoinDetailMock: vi.fn(),
}));

let sourcesParam = "";

vi.mock("next/dynamic", () => ({
  // Doubles are told apart by their own props, not by declaration order.
  default: () =>
    function DynamicYieldSection(props: {
      attribution?: unknown;
      availableSources?: Array<{ sourceKey: string }>;
      externalSourceKeys?: string[];
      benchmarkRate?: number;
      medianApy?: number;
    }) {
      if (props.attribution !== undefined) {
        return <div data-testid="yield-change-attribution" />;
      }
      return (
        <div
          data-testid="yield-history-chart"
          data-available-sources={(props.availableSources ?? []).map((source) => source.sourceKey).join(",")}
          data-external-source-keys={(props.externalSourceKeys ?? []).join(",")}
          data-benchmark-rate={props.benchmarkRate}
          data-median-apy={props.medianApy}
        />
      );
    },
}));

vi.mock("@/hooks/api-hooks", () => ({
  useYieldRankings: useYieldRankingsMock,
  useYieldHistory: useYieldHistoryMock,
}));
vi.mock("@/hooks/use-hydrated", () => ({ useHydrated: () => true }));

vi.mock("@shared/lib/stablecoins/client-detail", () => ({
  loadClientStablecoinDetail: loadClientStablecoinDetailMock,
}));

vi.mock("@/hooks/use-url-filters", async (importOriginal) => {
  const { useUrlFilters } = await importOriginal<typeof import("@/hooks/use-url-filters")>();
  return {
    useUrlFilters: () => {
      const url = useUrlFilters();
      return {
        ...url,
        getParam: (key: string) => key === "sources" && sourcesParam ? sourcesParam : url.getParam(key),
        replaceParams: replaceParamsMock,
      };
    },
  };
});

vi.mock("@/components/yield/pys-breakdown", () => ({
  PysBreakdown: ({ scalingFactor, score, pysNullReason }: { scalingFactor: number; score: number | null; pysNullReason?: string }) => (
    <div data-testid="pys-breakdown" data-scaling-factor={scalingFactor} data-score={score} data-null-reason={pysNullReason} />
  ),
}));

vi.mock("@/components/yield/yield-source-risk-card", () => ({
  YieldSourceRiskCard: () => <div data-testid="yield-source-risk-card" />,
}));

function makeRanking(overrides: Partial<YieldRanking> = {}): YieldRanking {
  return makeYieldDetailRanking({
    id: "usdn-smardex",
    symbol: "USDN",
    name: "SMARDEX USDN",
    benchmarkLabel: "SOFR",
    benchmarkRate: undefined,
    benchmarkSelectionMode: "fallback-usd",
    benchmarkIsFallback: true,
    ...overrides,
  });
}

function makeResponse(rankings: YieldRanking[] = []): YieldRankingsResponse {
  return makeYieldDetailResponse(rankings);
}

function staticCoin(
  id: string,
  name: string,
  symbol: string,
  yieldBearing: boolean,
): StablecoinStaticMeta {
  return {
    id,
    name,
    symbol,
    flags: {
      backing: "crypto-backed",
      pegCurrency: "USD",
      governance: "centralized",
      yieldBearing,
      rwa: false,
      navToken: false,
    },
  };
}

function setRankingsQuery(overrides: Record<string, unknown> = {}) {
  useYieldRankingsMock.mockReturnValue({
    data: makeResponse([]),
    meta: null,
    error: null,
    isLoading: false,
    ...overrides,
  });
}

function makeHistoryPoint(
  overrides: Partial<YieldHistoryPoint> & Pick<YieldHistoryPoint, "date" | "apy">,
): YieldHistoryPoint {
  return {
    apyBase: null,
    apyReward: null,
    exchangeRate: null,
    sourceTvlUsd: null,
    warningSignals: [],
    ...overrides,
  };
}

function setHistoryQuery(history: YieldHistoryPoint[] = [], overrides: Record<string, unknown> = {}) {
  useYieldHistoryMock.mockReturnValue({
    data: { current: null, history, methodology: { version: "v8.14" } },
    dataUpdatedAt: Date.now(),
    meta: null,
    error: null,
    isLoading: false,
    refetch: vi.fn(),
    ...overrides,
  });
}

function renderWorkbench() {
  return render(<YieldAnalysisClient id="usdn-smardex" staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)} />);
}

function timelineCards() {
  return [document.getElementById("warning-signals")!, document.getElementById("source-switches")!];
}

describe("YieldAnalysisClient", () => {
  beforeEach(() => {
    sourcesParam = "";
    replaceParamsMock.mockReset();
    useYieldRankingsMock.mockReset();
    useYieldHistoryMock.mockReset();
    loadClientStablecoinDetailMock.mockReset();
    loadClientStablecoinDetailMock.mockImplementation(async (id: string) =>
      id === "benji-franklin-templeton"
        ? {
            id,
            listingStatusReview: {
              reason: "Temporarily withheld because permitted runtime sources do not provide a positive circulating supply or market cap.",
            },
          }
        : null,
    );
    setHistoryQuery();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads the shared workbench from the URL and adopts history navigation", async () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    loadClientStablecoinDetailMock.mockResolvedValue({ notices: [{ type: "warning", kind: "paused", title: "Protocol paused", message: "Notice from detail projection." }] });
    const open = (query: string) => act(() => {
      window.history.replaceState(null, "", `/yield/coin/?${query}`);
      window.dispatchEvent(new Event("popstate"));
    });
    open("id=usdn-smardex&sources=alt-source");
    const view = render(<YieldCoinWorkbench />);
    expect(useYieldHistoryMock).toHaveBeenCalledWith("usdn-smardex", { days: 90, mode: "best" });
    expect(screen.getByTestId("yield-history-chart").getAttribute("data-external-source-keys")).toBe("alt-source");
    expect(await screen.findByText("Protocol paused")).toBeTruthy();
    expect(document.title).toBe("USDN Yield Workbench | Pharos");
    open("id=missing");
    expect(screen.getByText("Stablecoin not found.")).toBeTruthy();
    open("id=usdc-circle");
    expect(screen.getByText("No yield data available")).toBeTruthy();
    open("id=usdn-smardex&sources=alt-source");
    expect(screen.getByTestId("yield-history-chart").getAttribute("data-external-source-keys")).toBe("alt-source");
    view.unmount();
    window.history.replaceState(null, "", "/");
  });

  it("renders the ready workbench from the shared model and filters URL sources", () => {
    sourcesParam = " stale-source , alt-source ";
    setRankingsQuery({ data: makeResponse([makeRanking()]) });

    render(
      <YieldAnalysisClient
        id="usdn-smardex"
        staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
      />,
    );

    expect(screen.getByRole("link", { name: "Dossier" }).getAttribute("href")).toMatch(/^\/stablecoin\/usdn-smardex\/?$/);
    expect(screen.getByText("Yield workbench").getAttribute("aria-current")).toBe("page");
    expect(screen.getByTestId("pys-breakdown").getAttribute("data-scaling-factor")).toBe("8");
    expect(screen.getByTestId("yield-source-risk-card")).toBeTruthy();
    const chart = screen.getByTestId("yield-history-chart");
    expect(chart.getAttribute("data-available-sources")).toBe("primary-source,alt-source");
    expect(chart.getAttribute("data-external-source-keys")).toBe("alt-source");
    expect(chart.getAttribute("data-benchmark-rate")).toBe("0.031");
    expect(chart.getAttribute("data-median-apy")).toBe("0.04");
    expect(screen.getByRole("button", { name: "Reset to all sources" })).toBeTruthy();
  });

  it("withholds expired cached PYS on mount before timers run", () => {
    const receivedAt = 1_776_000_000_000;
    vi.useFakeTimers({ now: receivedAt });
    const data = makeDeliveryOnlyYieldResponse();
    data.rankings[0].id = "usdn-smardex";
    setRankingsQuery({ data, dataUpdatedAt: receivedAt });
    vi.setSystemTime(receivedAt + 2000);
    renderWorkbench();
    const score = screen.getByTestId("pys-breakdown");
    expect(score.hasAttribute("data-score")).toBe(false);
    expect(score.getAttribute("data-null-reason")).toBe("source-stale");
  });

  it("withdraws PYS and reranks the peer rail at the delivery deadline", () => {
    vi.useFakeTimers({ now: 1_776_000_000_000 });
    const data = makeDeliveryOnlyYieldResponse([makeRanking({ id: "usdt-tether", symbol: "USDT", liveRank: 2 })]);
    data.rankings[0].id = "usdn-smardex";
    setRankingsQuery({ data, dataUpdatedAt: Date.now() });
    renderWorkbench();
    const peer = () => within(screen.getByRole("link", { name: /Compare USDT with/ }));
    const score = () => screen.getByTestId("pys-breakdown");
    act(() => vi.advanceTimersByTime(1999));
    expect(score().getAttribute("data-score")).toBe("64");
    expect(peer().getByText("#2")).toBeTruthy();
    expect(peer().getByText("Below")).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(score().hasAttribute("data-score")).toBe(false);
    expect(score().getAttribute("data-null-reason")).toBe("source-stale");
    expect(peer().getByText("#1")).toBeTruthy();
    expect(peer().getByText("Above")).toBeTruthy();
  });

  it("leads with decision-critical notices above the yield figures, never history", async () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    const deadline = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
    const { container } = render(
      <YieldAnalysisClient
        id="usdn-smardex"
        staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
        notices={[{ type: "warning", title: "Paused", message: "M.", kind: "paused" }, { type: "warning", title: "Wind-down", message: "M.", kind: "deadline", deadline },
          { type: "info", title: "Caveat", message: "M." }, { type: "warning", title: "Exploit", message: "M.", kind: "history" }]}
      />,
    );
    const stack = container.querySelector("[data-notice-stack]")!;
    expect(stack.textContent).toContain("Paused");
    expect(stack.textContent).not.toMatch(/Caveat|Exploit/);
    expect(stack.compareDocumentPosition(screen.getByTestId("pys-breakdown")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await waitFor(() => expect(stack.textContent).toContain("in 9 days"));
  });

  it("retains the workbench without reader notices for refresh errors and quality advisories (ADR-42)", () => {
    setRankingsQuery({
      data: makeResponse([makeRanking()]),
      error: new Error("refresh failed"),
      meta: { warning: "Required input quality degraded" },
      refetch: vi.fn(),
    });
    render(<YieldAnalysisClient id="usdn-smardex" staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("Required input quality degraded")).toBeNull();
    expect(screen.getByTestId("yield-history-chart")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it.each([false, true])("keeps the fallback or workbench when optional metadata rejects (ranking: %s)", async (ready) => {
    const id = ready ? "sbold-k3-capital" : "usdn-smardex";
    setRankingsQuery({ data: makeResponse(ready ? [makeRanking({ id, symbol: "sBOLD" })] : []) });
    loadClientStablecoinDetailMock.mockRejectedValueOnce(new Error("detail import failed"));
    render(<YieldAnalysisClient id={id} staticCoin={staticCoin(id, id, id, true)} />);
    const alert = "Exploited: vault paused, do not deposit";
    if (ready) expect(screen.getByText(alert)).toBeTruthy();
    await act(async () => {});
    if (ready) expect(screen.getByText(alert)).toBeTruthy();
    expect(ready
      ? screen.getByTestId("yield-history-chart")
      : screen.getByText("Yield tracking is expected for this stablecoin, but the latest ranking snapshot is not available yet.")
    ).toBeTruthy();
  });

  it.each([
    {
      id: "usdn-smardex",
      coin: staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true),
      expected: "Yield tracking is expected for this stablecoin, but the latest ranking snapshot is not available yet.",
    },
    {
      id: "usdc-circle",
      coin: staticCoin("usdc-circle", "USD Coin", "USDC", false),
      expected:
        "This stablecoin doesn't currently have yield data tracked. The protocol may not expose a yield-bearing pool, or the source is not on the curated allowlist.",
    },
    {
      id: "u-united-stables",
      coin: staticCoin("u-united-stables", "United Stables", "U", false),
      expected: "Yield tracking is expected for this stablecoin, but the latest ranking snapshot is not available yet.",
    },
    {
      id: "buck-buck-assets",
      coin: staticCoin("buck-buck-assets", "Buck", "BUCK", true),
      expected: "This stablecoin is frozen; historical yield data is no longer being refreshed.",
    },
    {
      id: "brd-volpon",
      coin: staticCoin("brd-volpon", "BRD Stablecoin", "BRD", true),
      expected: "BRD Stablecoin is in pre-launch tracking. Yield history will appear here once the stablecoin is live and the cron has observed source data.",
    },
    {
      id: "benji-franklin-templeton",
      coin: staticCoin("benji-franklin-templeton", "Franklin OnChain U.S. Government Money Fund", "BENJI", true),
      expected:
        "Temporarily withheld because permitted runtime sources do not provide a positive circulating supply or market cap.",
    },
  ])("renders the $id lifecycle body inside the shared frame", async ({ id, coin, expected }) => {
    setRankingsQuery();

    render(<YieldAnalysisClient id={id} staticCoin={coin} />);

    expect([`/stablecoin/${id}`, `/stablecoin/${id}/`]).toContain(
      screen.getByRole("link", { name: "Dossier" }).getAttribute("href"),
    );
    await waitFor(() => expect(screen.getByText(expected)).toBeTruthy());
  });

  it("labels NAV tokens with their reference asset but keeps the peer cohort on its own peg", () => {
    setRankingsQuery({
      data: makeResponse([
        makeRanking({ id: "xgld-unitas", symbol: "xGLD", name: "xGLD" }),
        makeRanking({ id: "fpi-frax", symbol: "FPI", name: "Frax Price Index" }),
        makeRanking({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" }),
      ]),
    });
    render(
      <YieldAnalysisClient
        id="xgld-unitas"
        staticCoin={{
          id: "xgld-unitas",
          name: "xGLD",
          symbol: "xGLD",
          pegReferenceSymbol: "XAUT",
          flags: {
            backing: "crypto-backed",
            pegCurrency: "VAR",
            governance: "centralized",
            yieldBearing: true,
            rwa: true,
            navToken: true,
          },
        }}
      />,
    );

    const header = screen.getByRole("heading", { name: "xGLD" }).closest("section")!;
    expect(header.textContent).toContain("XAUT-denominated NAV");
    expect(header.textContent).not.toContain("Variable");

    const peerRail = screen.getByRole("heading", { name: "Nearby yield context" }).closest("section")!;
    expect(peerRail.textContent).toContain("Variable peg peers by PYS rank");
    expect(peerRail.textContent).toContain("Frax Price Index");
    expect(peerRail.textContent).not.toContain("USDC");
    expect(peerRail.textContent).not.toContain("XAUT-denominated NAV peg peers");
  });

  it("renders the query error in the shared frame", () => {
    setRankingsQuery({ data: undefined, error: new Error("yield rankings failed") });

    render(
      <YieldAnalysisClient
        id="usdn-smardex"
        staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
      />,
    );

    expect(screen.getByRole("link", { name: "Dossier" }).getAttribute("href")).toMatch(/^\/stablecoin\/usdn-smardex\/?$/);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByText("yield rankings failed")).toBeTruthy();
  });


  it("withholds the all-clear when the fetched warning evidence is unreadable", () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([
      makeHistoryPoint({
        date: "2026-08-01T10:00:00Z",
        apy: 0.051,
        warningSignals: [],
        warningSignalsStatus: "unreadable",
      }),
    ]);

    renderWorkbench();

    expect(within(document.getElementById("warning-signals")!).queryByText(/No warning signals recorded/)).toBeNull();
  });

  it("publishes only the switch ledger, not the durable 30-day count over a different population", () => {
    setRankingsQuery({
      data: makeResponse([makeRanking({ sourceRisk: { sourceSwitchCount30d: 0 } as never })]),
    });
    setHistoryQuery([
      makeHistoryPoint({ date: "2026-08-01T10:00:00Z", apy: 0.05, yieldSource: "Primary Source" }),
      makeHistoryPoint({
        date: "2026-08-02T10:00:00Z", apy: 0.06, yieldSource: "Alt Source",
        sourceKey: "alt-source", sourceSwitch: true,
      }),
      makeHistoryPoint({
        date: "2026-08-03T10:00:00Z", apy: 0.05, yieldSource: "Primary Source",
        sourceKey: "primary-source", sourceSwitch: true,
      }),
    ]);

    renderWorkbench();

    const card = document.getElementById("source-switches")!;
    expect(card.querySelectorAll("li")).toHaveLength(2);
    expect(within(card).queryByText(/30 days/)).toBeNull();
    expect(within(card).queryByText(/30-day switch count/)).toBeNull();
  });

  it.each([
    ["loading", { data: undefined, error: null, isLoading: true }],
    ["failed", { data: undefined, error: new Error("history failed"), isLoading: false }],
  ] as const)("does not attribute a move from an unread history (%s)", (_state, overrides) => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([], overrides);

    renderWorkbench();

    expect(screen.queryByTestId("yield-change-attribution")).toBeNull();
  });

  it("groups same signal-source pairs inside the 24h bucket, counts repeats, and orders groups newest first", () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([
      makeHistoryPoint({ date: "2026-08-01T10:00:00Z", apy: 0.05, yieldSource: "Primary Source", warningSignals: ["yield-spike"] }),
      makeHistoryPoint({ date: "2026-08-02T10:00:00Z", apy: 0.05, yieldSource: "Primary Source", warningSignals: ["yield-spike"] }),
      // The APY change no longer splits the run: within one 24h bucket the
      // signal-source pair merges, and the row shows the newest occurrence's APY.
      makeHistoryPoint({ date: "2026-08-03T10:00:00Z", apy: 0.06, yieldSource: "Primary Source", warningSignals: ["yield-spike"] }),
      makeHistoryPoint({ date: "2026-08-04T10:00:00Z", apy: 0.06, yieldSource: "Alt Source", warningSignals: ["yield-divergence"] }),
    ]);

    render(
      <YieldAnalysisClient
        id="usdn-smardex"
        staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
      />,
    );

    const rows = Array.from(document.getElementById("warning-signals")!.querySelectorAll("li"));
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("Yield divergence");
    expect(rows[0]!.textContent).toContain("Alt Source at 0.06%");
    expect(rows[1]!.textContent).toContain("Yield spike");
    expect(rows[1]!.textContent).toContain("×2");
    expect(rows[1]!.textContent).toContain("Primary Source at 0.06%");
    expect(rows[1]!.textContent).toContain("–");
    expect(rows[2]!.textContent).toContain("Primary Source at 0.05%");
    expect(rows[2]!.textContent).not.toContain("×");
  });

  it("bounds every repeated warning group to 24h while retaining all seven interleaved occurrences", () => {
    const start = Date.parse("2026-08-01T00:00:00Z");
    const hourMs = 60 * 60 * 1000;
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([
      ...[0, 12, 24, 36, 48].map((hour) => makeHistoryPoint({
        date: new Date(start + hour * hourMs).toISOString(),
        apy: 0.05, yieldSource: "Primary Source", warningSignals: ["yield-spike"],
      })),
      makeHistoryPoint({ date: new Date(start + 12 * hourMs).toISOString(), apy: 0.05, yieldSource: "Primary Source", warningSignals: ["yield-divergence"] }),
      makeHistoryPoint({ date: new Date(start + 36 * hourMs).toISOString(), apy: 0.05, yieldSource: "Alt Source", warningSignals: ["yield-spike"] }),
    ]);
    render(<YieldAnalysisClient id="usdn-smardex" staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)} />);

    const rows = Array.from(document.getElementById("warning-signals")!.querySelectorAll("li"));
    const expectedGroups = [
      { first: 24, last: 48, count: 3, signal: "Yield spike", source: "Primary Source" },
      { first: 36, last: 36, count: 1, signal: "Yield spike", source: "Alt Source" },
      { first: 0, last: 12, count: 2, signal: "Yield spike", source: "Primary Source" },
      { first: 12, last: 12, count: 1, signal: "Yield divergence", source: "Primary Source" },
    ];
    expect(rows).toHaveLength(expectedGroups.length);
    let totalCount = 0;
    rows.forEach((row, index) => {
      const expected = expectedGroups[index]!;
      const count = Number(row.textContent?.match(/×(\d+)/)?.[1] ?? 1);
      totalCount += count;
      expect(count).toBe(expected.count);
      expect(expected.last - expected.first).toBeLessThanOrEqual(24);
      expect(row.textContent).toContain(formatChartDate(start + expected.first * hourMs, "with-time"));
      expect(row.textContent).toContain(formatChartDate(start + expected.last * hourMs, "with-time"));
      expect(row.textContent).toContain(expected.signal);
      expect(row.textContent).toContain(`${expected.source} at`);
    });
    expect(totalCount).toBe(7);
  });

  it("renders the source transition once and omits a switch stamped with an invalid date", () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([
      makeHistoryPoint({ date: "2026-08-01T10:00:00Z", apy: 0.05, yieldSource: "Primary Source" }),
      makeHistoryPoint({
        date: "2026-08-02T10:00:00Z",
        apy: 0.06,
        yieldSource: "Alt Source",
        sourceKey: "alt-source",
        sourceSwitch: true,
      }),
      makeHistoryPoint({
        date: "not-a-date",
        apy: 0.07,
        yieldSource: "Alt Source",
        sourceKey: "alt-source",
        sourceSwitch: true,
      }),
    ]);

    render(
      <YieldAnalysisClient
        id="usdn-smardex"
        staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
      />,
    );

    const rows = Array.from(document.getElementById("source-switches")!.querySelectorAll("li"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Primary Source → Alt Source");
    expect(rows[0]!.textContent).toContain("APY at switch: 0.06%");
  });

  it("renders the history error notice with retry in both timeline cards instead of a false all-clear", () => {
    const refetch = vi.fn();
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([], {
      data: undefined,
      meta: null,
      error: new Error("yield history failed"),
      refetch,
    });

    render(
      <YieldAnalysisClient
        id="usdn-smardex"
        staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
      />,
    );

    expect(document.getElementById("warning-signals")!.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(document.getElementById("source-switches")!.querySelectorAll('[role="status"]')).toHaveLength(1);
    for (const card of timelineCards()) expect(within(card).getByText("yield history failed")).toBeTruthy();
    expect(screen.queryByText(/No warning signals recorded/)).toBeNull();
    expect(screen.queryByText(/No source switches recorded/)).toBeNull();
    for (const card of timelineCards()) fireEvent.click(within(card).getByRole("button", { name: /Retry/ }));
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("retains both timelines when a background refresh fails over saved history", () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    const history = [
      makeHistoryPoint({ date: "2026-08-01T10:00:00Z", apy: 0.05, yieldSource: "Primary Source" }),
      makeHistoryPoint({ date: "2026-08-02T10:00:00Z", apy: 0, yieldSource: "Alt Source", sourceKey: "alt-source", sourceSwitch: true, warningSignals: ["yield-spike"] }),
    ];
    setHistoryQuery(history);
    const { rerender } = renderWorkbench();
    setHistoryQuery(history, { error: new Error("history refresh failed") });
    rerender(<YieldAnalysisClient id="usdn-smardex" staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)} />);

    const [warnings, switches] = timelineCards();
    expect(warnings.querySelector("li")!.textContent).toContain("Alt Source at 0.00%");
    expect(switches.querySelector("li")!.textContent).toContain("Primary Source → Alt Source");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("history refresh failed")).toBeNull();
  });

  it("keeps the bounded empty-history copy when a refresh fails over a saved empty history", () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([], { error: new Error("history refresh failed") });
    renderWorkbench();

    expect(screen.getByText(/No warning signals recorded/)).toBeTruthy();
    expect(screen.getByText(/No source switches recorded/)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows skeletons only while the initial history read has no data", () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([], { data: undefined, isLoading: true });
    renderWorkbench();
    for (const card of timelineCards()) expect(card.querySelector("li, [role='status']")).toBeNull();
    expect(screen.queryByText(/No warning signals recorded/)).toBeNull();
    expect(screen.queryByText(/No source switches recorded/)).toBeNull();
  });

  it.each([
    ["body", { data: { current: null, history: [], warning: "Source history incomplete" } }],
    ["header", { meta: { status: "degraded", warning: '110 - "Yield history freshness lookup failed; falling back to cache metadata."' } }],
    ["degraded clock", { meta: { updatedAt: Date.now() / 1000, status: "degraded", reason: "yield-publication-age" } }],
  ] as const)("keeps %s history advisories operator-only with the success empty copy (ADR-42)", (_case, overrides) => {
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([], overrides);
    renderWorkbench();

    expect(screen.queryByText(/Source history incomplete|freshness lookup failed/)).toBeNull();
    expect(screen.getByText(/No warning signals recorded/)).toBeTruthy();
    expect(screen.getByText(/No source switches recorded/)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([
    ["explicit stale", { updatedAt: Date.now() / 1000 - 100_000, status: "stale", reason: "yield-publication-age" }],
    ["cutoff unavailable", { updatedAt: null, status: "stale", reason: "publication-cutoff-unavailable" }],
  ] as const)("shows one deduplicated notice with retry above the timeline cards for %s history", (_case, meta) => {
    const refetch = vi.fn();
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([
      makeHistoryPoint({ date: "2026-08-01T10:00:00Z", apy: 0, yieldSource: "Primary Source", warningSignals: ["yield-spike"] }),
    ], { meta, refetch });
    renderWorkbench();

    const banners = screen.getAllByRole("status");
    expect(banners).toHaveLength(1);
    expect(banners[0]!.getAttribute("data-health-state")).toBe("stale");
    for (const card of timelineCards()) {
      expect(within(card).queryByRole("status")).toBeNull();
    }
    fireEvent.click(within(banners[0]!).getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    // Retained observations stay visible beside the notice, including observed-zero APY.
    expect(document.getElementById("warning-signals")!.querySelector("li")!.textContent).toContain("Primary Source at 0.00%");
  });

  it("shows the notice at the first millisecond beyond the producer's degraded budget without a refetch", async () => {
    const updatedAtSec = Date.parse("2026-08-01T00:00:00Z") / 1000;
    const degradedBudgetSec = 7_200;
    vi.useFakeTimers({ now: updatedAtSec * 1000 + degradedBudgetSec * 1000 - 1_000 });
    setRankingsQuery({ data: makeResponse([makeRanking()]) });
    setHistoryQuery([], {
      dataUpdatedAt: updatedAtSec * 1000,
      meta: { updatedAt: updatedAtSec, status: "degraded", freshBudgetSec: 1_800, degradedBudgetSec },
    });
    renderWorkbench();
    // Through hydration and up to the inclusive budget the clock is only degraded.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.queryByRole("status")).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(useYieldHistoryMock.mock.results.every((result) => result.value.refetch.mock.calls.length === 0)).toBe(true);
  });

  it("keeps the ready workbench mounted when a refetch errors over cached rankings", () => {
    setRankingsQuery({ data: makeResponse([makeRanking()]), error: new Error("refetch failed") });

    render(
      <YieldAnalysisClient
        id="usdn-smardex"
        staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
      />,
    );

    expect(screen.getByTestId("pys-breakdown")).toBeTruthy();
    expect(screen.getByTestId("yield-history-chart")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows asset-wide deadlines above the workbench and omits chain-scoped deadlines", () => {
    // A fixed clock keeps both deadlines inside their windows whatever day the suite runs.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T12:00:00Z"));
    try {
      setRankingsQuery({ data: makeResponse([makeRanking()]) });
      setHistoryQuery([]);
      render(
        <YieldAnalysisClient
          id="usdn-smardex"
          staticCoin={staticCoin("usdn-smardex", "SMARDEX USDN", "USDN", true)}
          notices={[
            { type: "warning", kind: "deadline", deadline: "2027-01-31", title: "Global sunset", message: "Redeem everywhere." },
            { type: "warning", kind: "deadline", deadline: "2026-12-15", chains: ["abstract"], title: "Abstract shutdown", message: "Bridge off Abstract." },
          ]}
        />,
      );
      expect(screen.getByText("Global sunset")).toBeTruthy();
      expect(screen.queryByText("Abstract shutdown")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
