// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import FreezeWatchClient from "./client";
import FreezeWatchPage from "./page";
import FreezeWatchCoinPage, { generateMetadata as generateFreezeWatchCoinMetadata, generateStaticParams } from "./[coin]/page";
import FreezeFreeStablecoinsPage from "../stablecoins/freeze-free/page";
import { installMatchMediaMock } from "@/test-utils/frontend";
import { apiFetchWithMeta, type ApiMeta } from "@/lib/api";
import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import type { BlacklistSummaryResponse } from "@shared/types/blacklist";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import { CLIENT_ACTIVE_STABLECOINS, CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";

const mocks = vi.hoisted(() => ({
  useBlacklistSummary: vi.fn(),
  useBlacklistEventsPage: vi.fn(),
  useStablecoins: vi.fn(),
  useReportCardsV9: vi.fn(),
  usePegSummary: vi.fn(),
  useDexLiquidityTable: vi.fn(),
  replaceParams: vi.fn(),
  stablecoinTable: vi.fn(),
}));

let currentSearch = "";

vi.mock("@/lib/page-metadata", () => ({ buildPageMetadata: vi.fn((input: unknown) => input) }));

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

vi.mock("@/hooks/use-blacklist-events", () => ({
  useBlacklistSummary: mocks.useBlacklistSummary,
  useBlacklistEventsPage: mocks.useBlacklistEventsPage,
}));

vi.mock("@/hooks/use-stablecoins", () => ({
  useStablecoins: mocks.useStablecoins,
}));

vi.mock("@/hooks/api-hooks", () => ({
  useReportCardsV9Table: mocks.useReportCardsV9,
  usePegSummary: mocks.usePegSummary,
  useDexLiquidityTable: mocks.useDexLiquidityTable,
}));

vi.mock("@/hooks/use-url-filters", () => ({
  useUrlFilters: () => ({ searchParams: new URLSearchParams(currentSearch), replaceParams: mocks.replaceParams }),
}));

vi.mock("@/lib/analytics", () => ({
  trackEvent: vi.fn(),
  trackSearch: vi.fn(),
}));

vi.mock("@/components/freezewatch/usds-status-card", () => ({
  UsdsStatusCard: () => <div data-testid="usds-status-card" />,
}));

vi.mock("@/components/freezewatch/eurc-blacklist-card", () => ({
  EurcBlacklistCard: () => <div data-testid="eurc-blacklist-card" />,
}));

vi.mock("@/components/coin-cross-tracker-hatnote", () => ({
  CoinCrossTrackerHatnote: () => <div data-testid="coin-cross-tracker-hatnote" />,
}));

vi.mock("@/components/freezewatch/blacklist-table", () => ({
  BlacklistTable: ({ isLoading }: { isLoading: boolean }) => (
    <div data-testid="blacklist-table" data-loading={String(isLoading)} />
  ),
}));

vi.mock("@/components/stablecoin-directory/stablecoin-table", () => ({
  StablecoinTable: (props: { isLoading: boolean }) => {
    mocks.stablecoinTable(props);
    return <div data-testid="stablecoin-table" data-loading={String(props.isLoading)} />;
  },
}));

vi.mock("@/components/chart-primitives/quarterly-stacked-bar-chart", () => ({
  QuarterlyStackedBarChart: () => <div data-testid="quarterly-chart" />,
}));

interface QueryStub {
  data?: unknown;
  isLoading?: boolean;
  error?: unknown;
  dataUpdatedAt?: number;
  meta?: ApiMeta | null;
}

function stubQuery({ data, isLoading = false, error = null, dataUpdatedAt = data ? Date.now() : 0, meta = null }: QueryStub) {
  return { data, isLoading, error, dataUpdatedAt, refetch: vi.fn(), meta };
}

function makeSummary(): BlacklistSummaryResponse {
  return {
    chains: [{ id: "ethereum", name: "Ethereum" }, { id: "tron", name: "Tron" }],
    chart: [],
    totalEvents: 0,
    stats: {
      usdcBlacklisted: 0, usdtBlacklisted: 0, goldBlacklisted: 0, frozenAddresses: 0,
      destroyedTotal: 0, activeAddressCount: 0, activeFrozenTotal: 0, activeAmountGapCount: 0,
      trackedAddressCount: 0, trackedFrozenTotal: 0, trackedAmountGapCount: 0,
      recentCount: 0, recentCount24h: 0, recentFreezeCount24h: 0, recentFreezeCount7d: 0,
      recentFreezeAmount24hUsd: 0, recentFreezeAmount7dUsd: 0, recoverableGapCount: 0,
      perCoinBlacklistCounts: {}, perCoinTotalEvents: { USDC: 0 }, perCoinFrozenAddressCount: {},
      perCoinFrozenTotal: { USDC: 0 }, perCoinDestroyedTotal: {},
      perCoinQuarterlyEventTypes: {}, perCoinRecentEventTypes: {},
    },
    coverage: {
      supported: [{
        symbol: "USDC", stablecoinId: "usdc-circle", chainId: "ethereum", chainName: "Ethereum",
        contractAddress: "0x1234", configKey: "usdc-ethereum", providerSource: "evm-logs",
        eventFamilies: ["blacklist"], eventTypes: ["blacklist"],
      }],
      unsupportedDeferred: [],
      counts: { supportedConfigs: 1, unsupportedDeferredConfigs: 0, bySymbol: { USDC: 1 }, byChain: { ethereum: 1 }, byProviderSource: { "evm-logs": 1 } },
    },
  };
}

beforeEach(() => {
  currentSearch = "";
  for (const mock of Object.values(mocks)) mock.mockReset();
  installMatchMediaMock();
  mocks.replaceParams.mockImplementation((update: (params: URLSearchParams) => void) => {
    const params = new URLSearchParams(currentSearch);
    update(params);
    currentSearch = params.toString();
  });
  mocks.useBlacklistSummary.mockReturnValue(stubQuery({ data: undefined, isLoading: true }));
  mocks.useBlacklistEventsPage.mockReturnValue(
    stubQuery({ data: { events: [], total: 0 }, isLoading: true }),
  );
  mocks.useStablecoins.mockReturnValue(stubQuery({ data: { peggedAssets: [] } }));
  mocks.useReportCardsV9.mockReturnValue(stubQuery({ data: { cards: [] } }));
  mocks.usePegSummary.mockReturnValue(stubQuery({ data: undefined }));
  mocks.useDexLiquidityTable.mockReturnValue(stubQuery({ data: undefined }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mockSummary = () => mocks.useBlacklistSummary.mockReturnValue(stubQuery({ data: makeSummary() }));

describe("FreezeWatchClient", () => {
  it("keeps the route coin through an address lookup", () => {
    currentSearch = "?stablecoin=USDT&chain=tron";
    const address = `0x${"1".repeat(40)}`;
    const { rerender } = render(<FreezeWatchClient initialCoin="PAXG" />);
    expect(screen.queryByRole("link", { name: "View events" })).toBeNull();
    expect(mocks.useBlacklistEventsPage).toHaveBeenCalledWith(expect.objectContaining({ stablecoin: "PAXG", chainId: undefined }));
    fireEvent.change(screen.getByLabelText("Check an address"), { target: { value: address } });
    fireEvent.click(screen.getByText("Show in ledger"));
    rerender(<FreezeWatchClient initialCoin="PAXG" />);
    expect(mocks.useBlacklistEventsPage).toHaveBeenLastCalledWith(expect.objectContaining({
      stablecoin: "PAXG", query: address,
    }));
  });

  it.each(["", "?stablecoin=USDT&chain=tron"])("applies the real USDC/Ethereum lattice cell from %s", (search) => {
    currentSearch = search;
    mockSummary();
    const { rerender } = render(<FreezeWatchClient />);
    fireEvent.click(screen.getByRole("button", { name: "USDC Ethereum coverage supported" }));
    expect(mocks.replaceParams).toHaveBeenCalledOnce();
    rerender(<FreezeWatchClient />);
    expect(new URLSearchParams(currentSearch).get("stablecoin")).toBe("USDC");
    expect(new URLSearchParams(currentSearch).get("chain")).toBe("ethereum");
    expect(mocks.useBlacklistEventsPage).toHaveBeenLastCalledWith(expect.objectContaining({
      stablecoin: "USDC", chainId: "ethereum", cursor: undefined,
    }));
  });

  it("names stale-success Supply independently of fresh blacklist clocks and ignores stale optional reportCards", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-20T12:00:00Z"));
    mockSummary();
    mocks.useBlacklistEventsPage.mockReturnValue(stubQuery({ data: { events: [], total: 0 } }));
    mocks.useReportCardsV9.mockReturnValue(stubQuery({
      data: { cards: [] },
      meta: {
        updatedAt: Date.now() / 1000 - 100, ageSeconds: 100, status: "stale",
        freshBudgetSec: 10, degradedBudgetSec: 20,
      },
    }));
    mocks.useStablecoins.mockReturnValue(stubQuery({
      data: { peggedAssets: [] }, meta: {
        updatedAt: Date.now() / 1000 - 100, ageSeconds: 100, status: "fresh",
        freshBudgetSec: 10, degradedBudgetSec: 20,
      },
    }));
    const { rerender } = render(<FreezeWatchClient />);
    const notice = screen.getByText((text) => text.startsWith("Supply last refreshed"));
    expect(notice.closest('[role="status"]')?.getAttribute("data-health-state")).toBe("stale");
    expect(notice.textContent).not.toContain("Blacklist");
    expect(screen.queryByText(/Report Cards/)).toBeNull();
    mocks.useStablecoins.mockReturnValue({
      ...mocks.useStablecoins.mock.results.at(-1)?.value, dataUpdatedAt: Date.now() + 1000,
    });
    rerender(<FreezeWatchClient />);
    expect(screen.getByText((text) => text.startsWith("Supply last refreshed"))).toBeTruthy();
  });

  it("names failed Supply without raising a page-top alarm for optional Report Cards", () => {
    mockSummary();
    mocks.useBlacklistEventsPage.mockReturnValue(stubQuery({ data: { events: [], total: 0 } }));
    mocks.useStablecoins.mockReturnValue(stubQuery({ error: new Error("supply offline") }));
    mocks.useReportCardsV9.mockReturnValue(stubQuery({ error: new Error("scores offline") }));
    render(<FreezeWatchClient />);
    expect(screen.getByText("Could not refresh Supply.")).toBeTruthy();
    expect(screen.queryByText(/Report Cards/)).toBeNull();
    expect(screen.queryByText(/Could not refresh Blacklist/)).toBeNull();
  });

  it("keeps retained supply and score data visible without reader refresh warnings", () => {
    currentSearch = "?status=yes";
    mocks.useStablecoins.mockReturnValue(stubQuery({ data: { peggedAssets: [] }, error: new Error("supply offline") }));
    mocks.useReportCardsV9.mockReturnValue(stubQuery({ data: { cards: [] }, error: new Error("scores offline") }));
    render(<FreezeWatchClient />);
    expect(screen.getByTestId("stablecoin-table")).toBeTruthy();
    expect(screen.queryByText(/Supply and Report Cards/)).toBeNull();
    expect(screen.queryByText(/Freeze status data is temporarily unavailable/)).toBeNull();
  });

  it("does not warn about support sources during their first pending reads", () => {
    mocks.useStablecoins.mockReturnValue(stubQuery({ isLoading: true }));
    mocks.useReportCardsV9.mockReturnValue(stubQuery({ isLoading: true }));
    render(<FreezeWatchClient />);
    expect(screen.queryByText(/has not populated|have not populated|Could not refresh/)).toBeNull();
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("keeps successful empty summary semantics in both real auxiliary panels", () => {
    const summary = makeSummary();
    summary.coverage!.supported = [];
    summary.coverage!.counts = {
      supportedConfigs: 0, unsupportedDeferredConfigs: 0, bySymbol: {}, byChain: {}, byProviderSource: {},
    };
    mocks.useBlacklistSummary.mockReturnValue(stubQuery({ data: summary }));
    render(<FreezeWatchClient />);
    expect(screen.getByText("Events tracked").nextElementSibling?.textContent).toBe("0");
    expect(screen.getByText(/No live coverage configurations/)).toBeTruthy();
    expect(screen.getByText(/No freeze-ledger quarter data/)).toBeTruthy();
  });

  it("retains auxiliary summary facts without reader notices for failed refreshes", () => {
    const summary = makeSummary();
    // The headline comes from the ledger total, which can exceed the archived
    // quarterly rows; keep the two figures distinct so the wiring is pinned.
    summary.totalEvents = 9;
    summary.stats.perCoinQuarterlyEventTypes.USDC = [{ quarter: "Q1 '26", blacklist: 7, unblacklist: 0, destroy: 0 }];
    mocks.useBlacklistSummary.mockReturnValue(stubQuery({ data: summary, error: new Error("summary offline") }));
    render(<FreezeWatchClient />);
    expect(screen.getByText("Events tracked").nextElementSibling?.textContent).toBe("9");
    expect(screen.getByRole("button", { name: "USDC Ethereum coverage supported" })).toBeTruthy();
    expect(screen.queryByText(/refresh failed/)).toBeNull();
  });

  it("reads the hero and the drilldown as unavailable when the support query fails", () => {
    const failure = new Error("stablecoin list unavailable");
    currentSearch = "?status=yes";
    mocks.useStablecoins.mockReturnValue(stubQuery({ data: undefined, error: failure }));

    render(<FreezeWatchClient />);

    expect(
      screen.getByText("Freezable supply data is temporarily unavailable. No status claim is being made."),
    ).toBeTruthy();
    expect(screen.getByText("Freeze status data is temporarily unavailable. No status claim is being made.")).toBeTruthy();
    // Support failures use the source-qualified freshness notice, not raw transport errors.
    expect(screen.getByText("Could not refresh Supply.")).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("$0")).toBeNull();
    expect(screen.queryByTestId("stablecoin-table")).toBeNull();
  });

  it("shows the freeze-exposed value as unavailable, not $0, when no exposed member reports supply", () => {
    const observedOnly = CLIENT_ACTIVE_STABLECOINS
      .filter((meta) => CLIENT_TRACKED_META_BY_ID.get(meta.id)?.blacklistStatus === false)
      .map((meta) => makeStablecoin({ id: meta.id, circulating: { peggedUSD: 1_000_000 } }));
    mockSummary();
    mocks.useStablecoins.mockReturnValue(stubQuery({ data: { peggedAssets: observedOnly } }));

    render(<FreezeWatchClient />);

    const stat = screen.getByText("Freeze-exposed value").closest("div");
    expect(stat?.textContent).toContain("—");
    expect(stat?.textContent).not.toContain("$0");
    // Registry counts stay visible.
    const chip = screen.getByRole("button", { name: `Universe: Active assets, ${CLIENT_ACTIVE_STABLECOINS.length} classified. What this counts` });
    fireEvent.click(chip);
    expect(screen.getByText(/includes .* stablecoins and .* tokenized funds/)).toBeTruthy();
  });

  it("keeps the support widgets out of the unavailable state when the support query answers", () => {
    currentSearch = "?status=yes";

    render(<FreezeWatchClient />);

    expect(screen.getByTestId("stablecoin-table").getAttribute("data-loading")).toBe("false");
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("passes compact DEX scores and the original producer generation to the drilldown", () => {
    currentSearch = "?status=yes";
    const dexLiquidity = { "usdc-circle": { liquidityScore: 0 }, "usdt-tether": { liquidityScore: null } };
    mocks.useDexLiquidityTable.mockReturnValue({
      ...stubQuery({ data: dexLiquidity }), meta: { updatedAt: 1_700_000_000 },
    });
    render(<FreezeWatchClient />);
    expect(mocks.stablecoinTable.mock.calls.at(-1)?.[0]).toMatchObject({
      dexLiquidity, sourceGenerations: { dexLiquidity: 1_700_000_000 },
    });
  });

  it("shows error notices instead of the empty-ledger copy and zeroed totals when the reads fail", () => {
    const failure = new Error("blacklist summary unavailable");
    mocks.useBlacklistSummary.mockReturnValue(stubQuery({ data: undefined, error: failure }));
    mocks.useStablecoins.mockReturnValue(stubQuery({ data: undefined, error: failure }));

    render(<FreezeWatchPage />);
    expect(screen.getByText(/core stablecoins with direct freeze controls/)).toBeTruthy();

    expect(screen.getByText("Freeze ledger chart is temporarily unavailable. No status claim is being made.")).toBeTruthy();
    expect(screen.queryByText("No freeze events recorded yet.")).toBeNull();
    expect(screen.queryByText("$0")).toBeNull();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("Events tracked")).toBeNull();
    expect(screen.queryByText(/No live coverage configurations/)).toBeNull();
    expect(screen.getByText(/Watched contract coverage is temporarily unavailable/)).toBeTruthy();
    expect(screen.getByText(/Intervention seismograph is temporarily unavailable/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry watched contract coverage" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry intervention seismograph" }));
    expect(mocks.useBlacklistSummary.mock.results.at(-1)?.value.refetch).toHaveBeenCalledTimes(2);
  });

  const ADDR = "0x" + "ab".repeat(20);
  const nowSec = Math.floor(Date.now() / 1000);
  const fresh = { updatedAt: nowSec, ageSeconds: 0, status: "fresh", freshBudgetSec: 60, degradedBudgetSec: 120 } as const;
  const empty = { events: [], total: 0, totalExact: true };
  const found = { events: [{ address: ADDR, stablecoin: "USDT", timestamp: 1700049600 }], total: 1 };
  it.each([
    ["found", { data: found, meta: fresh }, /Pharos records 1 freeze, release or wipe event for this address\. Latest: USDT, Nov 15, 2023\./],
    ["none", { data: empty, meta: fresh }, /No freeze, release or wipe event is recorded for this address on the contracts Pharos scans\./],
    ["stale", { data: empty, meta: { ...fresh, status: "stale" } }, null],
    ["client_aged_stale", { data: empty, meta: { ...fresh, updatedAt: nowSec - 121 } }, null],
    ["lookup_failed", {}, /Address lookup unverified/],
    ["loading", { isLoading: true }, null],
    ["failed", { error: new Error("down") }, null],
  ] as const)("address check, %s", async (scenario, page, sentence) => {
    currentSearch = `?q=${ADDR}`;
    const failed = scenario === "lookup_failed";
    if (failed) vi.stubGlobal("fetch", async () => Response.json(
      empty,
      { headers: { "X-Data-Age": "unavailable", "X-Data-Freshness": "unknown", "X-Data-Freshness-Reason": "freshness-lookup-failed" } },
    ));
    mocks.useBlacklistEventsPage.mockReturnValue(stubQuery(failed ? await apiFetchWithMeta("/api/blacklist") : page));
    render(<FreezeWatchClient />);
    expect(screen.getByText("Check an address")).toBeTruthy();
    if (sentence) expect(screen.getByText(sentence)).toBeTruthy();
    else expect(screen.queryByText(/records|No freeze, release/)).toBeNull();
  });

  it("auto-clears active ledger filters when checking an address and reveals the unfiltered verdict", () => {
    currentSearch = "?stablecoin=USDC&chain=ethereum";
    mockSummary();
    mocks.useBlacklistEventsPage.mockImplementation((params: { stablecoin?: string; query?: string }) =>
      stubQuery({
        data: params.stablecoin === "all" && params.query === ADDR ? found : empty,
        meta: fresh,
      }),
    );

    const { rerender } = render(<FreezeWatchClient />);
    fireEvent.change(screen.getByLabelText("Check an address"), { target: { value: ADDR } });
    rerender(<FreezeWatchClient />);

    expect(new URLSearchParams(currentSearch).get("stablecoin")).toBeNull();
    expect(new URLSearchParams(currentSearch).get("chain")).toBeNull();
    expect(new URLSearchParams(currentSearch).get("q")).toBe(ADDR);
    expect(screen.getByText(/Cleared active ledger filters/)).toBeTruthy();
    expect(screen.getByText(/Pharos records 1 freeze, release or wipe event for this address\./)).toBeTruthy();
  });

  it("uses renamed capability tiers without Safe haven, keeps a single Unfreezable share, deduplicates the seismograph heading, and scrolls from the lattice", () => {
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    const oneYes = CLIENT_ACTIVE_STABLECOINS.find((m) => CLIENT_TRACKED_META_BY_ID.get(m.id)?.blacklistStatus === true);
    const oneNo = CLIENT_ACTIVE_STABLECOINS.find((m) => CLIENT_TRACKED_META_BY_ID.get(m.id)?.blacklistStatus === false);
    mockSummary();
    mocks.useStablecoins.mockReturnValue(
      stubQuery({
        data: {
          peggedAssets: [
            ...(oneYes ? [makeStablecoin({ id: oneYes.id, circulating: { peggedUSD: 99_950_000_000 } })] : []),
            ...(oneNo ? [makeStablecoin({ id: oneNo.id, circulating: { peggedUSD: 50_000_000 } })] : []),
          ],
        },
      }),
    );

    const { container } = render(<FreezeWatchClient />);

    const jump = screen.getByRole("link", { name: "View events" });
    const search = screen.getByLabelText("Search events by address");
    expect(search.closest(jump.getAttribute("href")!)?.getAttribute("tabindex")).toBe("-1");

    // Renamed tiers & zero "Safe haven" or duplicate "Unfreezable market share" card.
    expect(screen.getByText("Direct freeze")).toBeTruthy();
    expect(screen.getByText("Upstream exposure")).toBeTruthy();
    expect(screen.getByText("Possible controls")).toBeTruthy();
    expect(screen.getByText("Unfreezable")).toBeTruthy();
    expect(screen.queryByText(/Safe haven/i)).toBeNull();
    expect(screen.queryByText(/Unfreezable market share/i)).toBeNull();

    // Non-zero tiny Unfreezable bar slice carries min-w-[4px] visual floor.
    const noSegment = container.querySelector('[data-bucket-segment="no"]');
    expect(noSegment?.className).toContain("min-w-[4px]");

    // Exactly one h2 for "Quarterly freeze, release, and wipe events".
    const seismographHeadings = screen.getAllByRole("heading", {
      name: "Quarterly freeze, release, and wipe events",
    });
    expect(seismographHeadings).toHaveLength(1);

    // SovereigntyLattice prose says "above" and clicking a cell scrolls smoothly to #data.
    expect(screen.getByText(/filter the event ledger above/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "USDC Ethereum coverage supported" }));
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });
});

describe("static FreezeWatch routes", () => {
  it("renders the curated coin coverage pages", async () => {
    expect(generateStaticParams()).toEqual([{ coin: "usdt" }, { coin: "usdc" }, { coin: "paxg" }]);
    for (const params of generateStaticParams()) {
      const meta = await generateFreezeWatchCoinMetadata({ params: Promise.resolve(params) });
      expect(meta.title).toBe(`${params.coin.toUpperCase()} Freeze History & Address Checker`);
      const page = document.createElement("div");
      page.innerHTML = renderToStaticMarkup(await FreezeWatchCoinPage({ params: Promise.resolve(params) }));
      const words = page.querySelector("[aria-labelledby=freeze-control-heading]")?.textContent?.toLowerCase().match(/[a-z]+/g);
      expect(new Set(words).size).toBeGreaterThanOrEqual(200);
      const events = params.coin === "usdc" ? "freeze or release" : "freeze, release or wipe";
      expect(page.querySelector("form h2")?.textContent).toContain(`${events} events`);
      expect(page.textContent).toContain(`no recorded ${events} events`);
      expect(page.querySelectorAll("tbody tr")).toHaveLength(params.coin === "paxg" ? 1 : params.coin === "usdt" ? 11 : 12);
    }
  });

  it("renders exactly the active reviewed-negative cohort", () => {
    const { capturedAtSec, safety: { publicationHealth: health } } = PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"]._meta.displayProjection;
    vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(capturedAtSec * 1000);
    const page = document.createElement("div");
    page.innerHTML = renderToStaticMarkup(<FreezeFreeStablecoinsPage />);
    const ids = Array.from(page.querySelectorAll("tbody th a")).map((link) => link.getAttribute("href")?.split("/")[2]);
    expect(ids.sort()).toEqual([
      "bold-liquity", "buck-bucket-protocol", "fusd-freedom-dollar",
      "invusd-inverse-finance", "iusd-indigo-protocol", "lusd-liquity", "nusd-nexus", "nxusd-nereus",
      "usdaf-asymmetry", "usdn-smardex", "usdu-unitas",
    ]);
    const generation = health.acceptedPublicationGenerationId;
    expect(page.textContent).toContain("C (57/100) · provisional");
    expect(page.querySelector("caption time")).toBeTruthy();
    try {
      health.acceptedPublicationGenerationId = "other-generation";
      page.innerHTML = renderToStaticMarkup(<FreezeFreeStablecoinsPage />);
      expect(page.textContent).not.toContain("/100");
      expect(page.querySelector("caption time")).toBeNull();
    } finally {
      health.acceptedPublicationGenerationId = generation;
    }
  });
});
