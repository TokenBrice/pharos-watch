// @vitest-environment jsdom

import { queryWrapper } from "@/test-utils/frontend";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { useStablecoinDetailViewModel } from "../use-stablecoin-detail-view-model";
import { DISABLED_DETAIL_QUERY_CONTROLS } from "./use-stablecoin-detail-view-model.test-support";
import { type ApiMeta, type StablecoinDetailSnapshot } from "@/lib/api";
import { seedStablecoinDetailQueryCache } from "@/lib/detail-snapshot";
import { deriveDataHealth } from "@/lib/data-health";
import { DATA_HEALTH_PRESETS } from "@/lib/data-health-config";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { DataHealthBanner } from "@/components/data-health-banner";
import { StaleDataBanner } from "@/components/stale-data-banner";
import { StablecoinDetailLiveSummaryStart, StablecoinDetailSnapshotHydrator } from "@/app/stablecoin/[id]/client";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import type { StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { buildDetailStaleQueries } from "@/lib/stablecoin-detail-query-view-model";
import { makeBuildStablecoinDetailViewModelParams } from "@/lib/__tests__/fixtures/stablecoin-detail-view-model";
import { usePsiBeaconState } from "@/hooks/use-psi-beacon-state";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function installPendingFetchRecorder(): string[] {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => { requests.push(String(input)); return new Promise<Response>(() => {}); }));
  return requests;
}

function detailSnapshot(generatedAt: number): StablecoinDetailSnapshot {
  return {
    version: 1, stablecoinId: "usdt-tether", generatedAt,
    updatedAt: { liveSummary: generatedAt, supplyHistory: generatedAt },
    lanes: {
      liveSummary: { price: 1, priceSource: null, priceConfidence: null, priceUpdatedAt: null, priceObservedAt: null, supplyObservedAt: Math.floor(generatedAt / 1000), circulating: { peggedUSD: 100 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {}, nativeSupply: { current: null, prevWeek: null, prevMonth: null } },
      supplyHistory: [],
    },
  };
}

describe("stablecoin detail request budget", () => {
  it("hydrates coin-scoped keys, preserves independent clocks, and marks missing clocks unknown", () => {
    const qc = new QueryClient(), now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const snap = detailSnapshot(now - 30_000);
    seedStablecoinDetailQueryCache(qc, snap);
    expect([qc.getQueryState(["stablecoins"]), qc.getQueryState(["peg-summary"]), qc.getQueryState(["stablecoin-detail", "usdt-tether"])]).toEqual([undefined, undefined, undefined]);
    expect(qc.getQueryData(["stablecoin-live-summary", "usdt-tether"])).toMatchObject({ data: snap.lanes.liveSummary, meta: { updatedAt: snap.updatedAt.liveSummary! / 1000, ageSeconds: 30, status: "fresh" } });
    expect(qc.getQueryData(["supply-history", "usdt-tether", 90])).toMatchObject({ data: [], meta: { updatedAt: snap.updatedAt.supplyHistory! / 1000, ageSeconds: 30, status: "fresh" } });
    qc.clear();

    const s2 = detailSnapshot(1_700_000_900_000);
    s2.updatedAt = { liveSummary: 1_700_000_100_000, supplyHistory: 1_699_900_000_000 };
    seedStablecoinDetailQueryCache(qc, s2);
    const liveKey = ["stablecoin-live-summary", "usdt-tether"], histKey = ["supply-history", "usdt-tether", 90];
    expect([qc.getQueryState(liveKey)?.dataUpdatedAt, qc.getQueryState(histKey)?.dataUpdatedAt]).toEqual([s2.updatedAt.liveSummary, s2.updatedAt.supplyHistory]);
    const live = { data: { ...s2.lanes.liveSummary!, price: 1.01 }, meta: { updatedAt: 1_700_000_500, ageSeconds: 0, status: "fresh" } };
    qc.setQueryData(liveKey, live, { updatedAt: Date.now() });
    seedStablecoinDetailQueryCache(qc, s2);
    expect(qc.getQueryData(liveKey)).toEqual(live);
    qc.clear();

    const s3 = detailSnapshot(now); s3.updatedAt = {};
    seedStablecoinDetailQueryCache(qc, s3);
    for (const key of [liveKey, histKey]) {
      expect(qc.getQueryState(key)?.dataUpdatedAt).toBe(0);
      expect(qc.getQueryData(key)).toMatchObject({ meta: { updatedAt: null, ageSeconds: null, status: "unknown" } });
    }
    qc.clear();
  });

  it.each(["stale", "unknown"] as const)("keeps HTTP-200 %s producer metadata through registered queries and the dossier", async (mode) => {
    const now = Date.now(), srcSec = Math.floor(now / 1000) - 7200;
    const headers: Record<string, string> = mode === "stale"
      ? { "X-Data-Updated-At": String(srcSec), "X-Data-Age": "7200", "X-Data-Freshness": "stale", Warning: '110 - "Response is stale"' }
      : { "X-Data-Age": "unavailable", "X-Data-Freshness": "unknown" };
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/stablecoin-live-summary/usdt-tether")) return Response.json(detailSnapshot(srcSec * 1000).lanes.liveSummary, { headers });
      if (url.includes("/supply-history")) return Response.json([{ date: srcSec, circulatingUsd: 100, price: 1 }], { headers });
      return new Promise<Response>(() => {});
    }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }), coin = TRACKED_META_BY_ID.get("usdt-tether")!;
    const { result, unmount } = renderHook(() => useStablecoinDetailViewModel({ id: coin.id, coin, summary: null, supplementalQueryControls: DISABLED_DETAIL_QUERY_CONTROLS }), { wrapper: queryWrapper(qc) });
    await waitFor(() => expect([result.current.status, qc.getQueryState(["supply-history", coin.id, 90])?.status]).toEqual(["ready", "success"]));
    await qc.refetchQueries({ queryKey: ["stablecoin-live-summary", coin.id] });
    await qc.refetchQueries({ queryKey: ["supply-history", coin.id, 90] });
    expect(qc.getQueryState(["stablecoin-live-summary", coin.id])?.dataUpdatedAt).toBeGreaterThan(srcSec * 1000);
    if (result.current.status !== "ready") throw new Error("Expected ready dossier");
    for (const q of [result.current.staleQueries.find((x) => x.preset === "stablecoins")!, result.current.staleQueries.find((x) => x.label === "Supply history")!]) {
      const health = deriveDataHealth({ ...(q.preset ? DATA_HEALTH_PRESETS[q.preset] : { label: q.label!, staleTime: q.staleTime! }), ...q }, now);
      expect([health.state, health.dataUpdatedAt, q.meta?.updatedAt]).toEqual([mode === "stale" ? "stale" : "unavailable", mode === "stale" ? srcSec * 1000 : 0, mode === "stale" ? srcSec : null]);
    }
    expect(result.current.supplyUpdatedAt).toBe(mode === "stale" ? srcSec * 1000 : 0);
    unmount(); qc.clear();
  });

  it("loads all hero metrics while leaving offscreen-only lanes gated", async () => {
    const requests = installPendingFetchRecorder(), qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }), coin = TRACKED_META_BY_ID.get("usdt-tether")!;
    const { rerender } = renderHook(({ flowsNear }) => useStablecoinDetailViewModel({
      id: coin.id, coin, summary: null,
      supplementalQueryControls: { liquidity: true, reportCards: true, redemption: false, yield: true, stress: true, flows: flowsNear, blacklist: false, reserves: false },
    }), { initialProps: { flowsNear: false }, wrapper: queryWrapper(qc) });
    await waitFor(() => expect(requests).toHaveLength(7));
    for (const p of ["/api/stablecoin-live-summary/usdt-tether", "/api/peg-summary?stablecoin=usdt-tether", "/api/supply-history?stablecoin=usdt-tether&days=90", "/api/yield-rankings-coin?stablecoin=usdt-tether", "/api/dex-liquidity-coin?stablecoin=usdt-tether", "/api/report-cards/v9-detail?stablecoin=usdt-tether", "/api/stress-signals?stablecoin=usdt-tether&days=1"]) expect(requests.some((r) => r.includes(p))).toBe(true);
    expect(requests.some((p) => /\/api\/(?:dex-liquidity|yield-rankings|redemption-backstops|peg-summary|stress-signals|mint-burn-flows)(?:\?|$)/.test(p) && !p.includes("stablecoin="))).toBe(false);
    expect(requests.some((p) => /\/api\/report-cards\/v9(?:\?|$)/.test(p))).toBe(false);
    rerender({ flowsNear: true });
    await waitFor(() => expect(requests).toHaveLength(8));
    expect(requests[7]).toContain("/api/mint-burn-flows?stablecoin=usdt-tether");
    qc.clear();

    const u = TRACKED_META_BY_ID.get("susdt-spark")!, uReqs = installPendingFetchRecorder(), uQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderHook(() => useStablecoinDetailViewModel({ id: u.id, coin: u, summary: null, supplementalQueryControls: { ...DISABLED_DETAIL_QUERY_CONTROLS, flows: true } }), { wrapper: queryWrapper(uQc) });
    await waitFor(() => expect(uReqs.length).toBeGreaterThanOrEqual(2));
    expect(uReqs.some((p) => p.includes("/api/mint-burn-flows"))).toBe(false);
    uQc.clear();
  });
});

async function hydrateSavedHtml(html: string, element: ReactElement, expectedText: string) {
  const container = document.createElement("div"); container.innerHTML = html;
  const errors: unknown[] = [], consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
  const root = hydrateRoot(container, element, { onRecoverableError: (e) => errors.push(e) });
  try {
    await waitFor(() => expect(container.textContent).toContain(expectedText));
    expect(errors).toEqual([]);
    expect(consoleErr.mock.calls.filter((a) => /hydration|hydrated|server rendered|did not match/i.test(a.join(" ")))).toEqual([]);
  } finally { await act(() => root.unmount()); consoleErr.mockRestore(); }
}

describe("data-health hydration", () => {
  const savedAt = Date.parse("2026-09-06T12:00:00Z");

  it("hydrates fresh query, timezone, failed refresh, producer age, and aging beacon without extra reads", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(savedAt);
    const el = <StaleDataBanner queries={[{ label: "Liquidity", dataUpdatedAt: savedAt, staleTime: 15 * 60_000, hasData: true }]} />;
    const html = renderToString(el);
    now.mockReturnValue(savedAt + 6 * 3600_000);
    await hydrateSavedHtml(html, el, "Showing an older snapshot");

    now.mockReturnValue(savedAt);
    expect(renderToString(<StaleDataBanner queries={[{ label: "Liquidity", dataUpdatedAt: savedAt, staleTime: 15 * 60_000, hasData: true, error: new Error("offline") }]} />)).toBe("");
    const aged = renderToString(<StaleDataBanner queries={[{ label: "Liquidity", dataUpdatedAt: savedAt, staleTime: 3600_000, hasData: true, meta: { updatedAt: (savedAt - 13 * 3600_000) / 1000, ageSeconds: 13 * 3600, status: "stale" } }]} />);
    expect([aged.includes("Showing an older snapshot"), aged.includes("Last successful update:")]).toEqual([true, true]);

    let timeZone = "UTC";
    const orig = Date.prototype.toLocaleString;
    vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (this: Date, locale, options) { return orig.call(this, locale ?? "en-US", { ...options, timeZone: options?.timeZone ?? timeZone }); });
    const tzEl = <DataHealthBanner showFreshTimestamp entries={[deriveDataHealth({ label: "Liquidity", dataUpdatedAt: savedAt, staleTime: 15 * 60_000, hasData: true })]} />;
    const tzHtml = renderToString(tzEl);
    expect(tzHtml).toContain("UTC");
    timeZone = "America/Los_Angeles";
    await hydrateSavedHtml(tzHtml, tzEl, "5:00 AM PDT");

    vi.useFakeTimers(); vi.setSystemTime(savedAt);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 0; });
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const meta = { updatedAt: savedAt / 1000, ageSeconds: 0, status: "fresh" as const, freshBudgetSec: 1, degradedBudgetSec: 2 };
    function Beacon() {
      const b = usePsiBeaconState({ current: { score: 95, band: "STEADY", computedAt: savedAt / 1000 }, meta, dataUpdatedAt: savedAt });
      return <output data-testid="beacon">{b.isCurrent ? "current" : "retained"}</output>;
    }
    const mounted = render(<><Beacon /><StaleDataBanner queries={[{ label: "Prices", dataUpdatedAt: savedAt, staleTime: 1000, hasData: true, meta }]} /></>);
    const banner = () => mounted.container.querySelector("[data-health-state]");
    expect([screen.getByTestId("beacon").textContent, banner()]).toEqual(["current", null]);
    act(() => vi.advanceTimersByTime(1001));
    expect([screen.getByTestId("beacon").textContent, banner()]).toEqual(["retained", null]);
    act(() => vi.advanceTimersByTime(1000));
    expect([banner()?.getAttribute("data-health-state"), fetch.mock.calls.length]).toEqual(["stale", 0]);
    mounted.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hydrates settled stale reserves and saved live-summary banner before prefetch settles", async () => {
    vi.spyOn(Date, "now").mockReturnValue(savedAt + 600 * 3600_000);
    const params = makeBuildStablecoinDetailViewModelParams({ supplemental: { reserves: {
      enabled: true, dataUpdatedAt: Date.now(),
      live: { mode: "live-stale", reserves: [], estimated: false, liveAt: savedAt / 1000, sync: { enabled: true, status: "ok", stale: true, bootstrap: false, freshness: { stale: true, staleReasons: ["fetch-age"], assessedAt: Date.now() / 1000, fetchedAt: savedAt / 1000, attemptId: "orig", fetchAgeSec: 600 * 3600, fetchBudgetSec: 48 * 3600, freshnessMode: "not-applicable", sourceFreshnessInvalid: false, sourceTimestamp: null, sourceAgeSec: null, sourceAgeBudgetSec: null, sourceAgeBudgetCap: null } } },
    } } });
    const resEl = <StaleDataBanner queries={buildDetailStaleQueries(params.queries, params.supplemental, "usdt-tether").filter((q) => q.label === "Live Reserves")} />;
    const resHtml = renderToString(resEl);
    expect(resHtml).toContain('data-health-state="stale"');
    await hydrateSavedHtml(resHtml, resEl, "Showing an older snapshot");

    vi.spyOn(Date, "now").mockReturnValue(savedAt + 10 * 3600_000);
    const id = "usdt-tether", queryKey = FRONTEND_API_QUERY_DESCRIPTORS.stablecoinLiveSummary(id).queryKey;
    const summary = { price: 1, circulating: { peggedUSD: 100 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {}, nativeSupply: { current: 100, prevWeek: 100, prevMonth: 100 } } as unknown as StablecoinLiveSummary;
    const settled = { data: summary, meta: { updatedAt: savedAt / 1000, ageSeconds: 36000, status: "stale" } as ApiMeta };
    const serverQc = new QueryClient(), browserQc = new QueryClient();
    for (const qc of [serverQc, browserQc]) seedStablecoinDetailQueryCache(qc, { version: 1, stablecoinId: id, generatedAt: savedAt, updatedAt: { liveSummary: savedAt }, lanes: { liveSummary: summary } });
    const serverPrefetch = vi.spyOn(serverQc, "prefetchQuery").mockResolvedValue(undefined);
    const prefetch = vi.spyOn(browserQc, "prefetchQuery").mockImplementation(async () => { browserQc.setQueryData(queryKey, settled, { updatedAt: savedAt }); });
    function Slot() {
      const q = useQuery({ queryKey, queryFn: async () => settled, staleTime: Infinity });
      return <StaleDataBanner queries={[{ label: "Detail snapshot", dataUpdatedAt: q.dataUpdatedAt, staleTime: 15 * 60_000, hasData: Boolean(q.data), meta: q.data?.meta }]} />;
    }
    const html = renderToString(<QueryClientProvider client={serverQc}><StablecoinDetailLiveSummaryStart id={id}><Slot /></StablecoinDetailLiveSummaryStart></QueryClientProvider>);
    expect(serverPrefetch).not.toHaveBeenCalled();
    try {
      await hydrateSavedHtml(html, <QueryClientProvider client={browserQc}><StablecoinDetailLiveSummaryStart id={id}><Slot /></StablecoinDetailLiveSummaryStart></QueryClientProvider>, "Showing an older snapshot");
      expect(prefetch).toHaveBeenCalledTimes(1);
    } finally { serverQc.clear(); browserQc.clear(); }
  });
});

describe("stablecoin detail request budget", () => {
  it("census: every frozen profile reads no current-only lane with every viewport gate open", { tags: ["nightly"] }, async () => {
    const frozen = [...TRACKED_META_BY_ID.values()].filter((c) => c.status === "frozen");
    expect(frozen.length).toBeGreaterThan(0);
    const forbidden = /\/api\/(?:stablecoin-live-summary|peg-summary|dex-liquidity|report-cards|redemption-backstop|yield-rankings|stress-signals|mint-burn-flows|stablecoin-reserves)/;
    for (const coin of frozen) {
      const reqs = installPendingFetchRecorder(), qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}><StablecoinDetailLiveSummaryStart id={coin.id} frozen>{children}</StablecoinDetailLiveSummaryStart></QueryClientProvider>;
      renderHook(() => useStablecoinDetailViewModel({ id: coin.id, coin, summary: null, supplementalQueryControls: { liquidity: true, reportCards: true, redemption: true, yield: true, stress: true, flows: true, blacklist: true, reserves: true } }), { wrapper });
      await waitFor(() => expect(reqs.some((p) => p.includes(`/api/supply-history?stablecoin=${coin.id}&days=90`))).toBe(true));
      expect(reqs.filter((p) => forbidden.test(p))).toEqual([]);
      qc.clear(); vi.unstubAllGlobals();
    }
  });

  it("hydrates fresh eager lanes, refetches expired snapshots, and deduplicates stale summary reads", async () => {
    const reqs = installPendingFetchRecorder(), coin = TRACKED_META_BY_ID.get("usdt-tether")!;
    const mount = (snapshot: StablecoinDetailSnapshot, onHook?: (qc: QueryClient) => void) => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}><StablecoinDetailSnapshotHydrator snapshot={snapshot}><StablecoinDetailLiveSummaryStart id={coin.id}>{children}</StablecoinDetailLiveSummaryStart></StablecoinDetailSnapshotHydrator></QueryClientProvider>
      );
      return { qc, ...renderHook(() => { onHook?.(qc); return useStablecoinDetailViewModel({ id: coin.id, coin, summary: null, supplementalQueryControls: DISABLED_DETAIL_QUERY_CONTROLS }); }, { wrapper }) };
    };
    const fresh = mount(detailSnapshot(Date.now()));
    await waitFor(() => expect([fresh.result.current.status, reqs.length]).toEqual(["ready", 1]));
    expect([reqs[0].includes("/api/peg-summary?stablecoin=usdt-tether"), fresh.qc.getQueryState(["stablecoins"]), Boolean(fresh.qc.getQueryState(["peg-summary", "usdt-tether"])), Boolean(fresh.qc.getQueryData(["stablecoin-live-summary", "usdt-tether"]))]).toEqual([true, undefined, true, true]);
    fresh.unmount(); fresh.qc.clear(); reqs.length = 0;

    const expired = mount(detailSnapshot(Date.now() - 25 * 60 * 60 * 1000));
    await waitFor(() => expect(reqs).toHaveLength(3));
    for (const p of ["/api/stablecoin-live-summary/usdt-tether", "/api/peg-summary?stablecoin=usdt-tether", "/api/supply-history?stablecoin=usdt-tether&days=90"]) expect(reqs.some((r) => r.includes(p))).toBe(true);
    expired.unmount(); expired.qc.clear(); reqs.length = 0;

    let firstStatus: string | undefined;
    const stale = mount(detailSnapshot(Date.now() - 10 * 60 * 1000), (qc) => { firstStatus ??= qc.getQueryState(["stablecoin-live-summary", coin.id])?.fetchStatus; });
    expect(firstStatus).toBe("idle");
    await waitFor(() => expect(reqs.filter((p) => p.includes("/stablecoin-live-summary/"))).toHaveLength(1));
    expect([reqs[0].includes("/stablecoin-live-summary/usdt-tether"), reqs.some((p) => p.includes("/stablecoin/"))]).toEqual([true, false]);
    stale.rerender();
    expect(reqs.filter((p) => p.includes("/stablecoin-live-summary/"))).toHaveLength(1);
    stale.unmount(); stale.qc.clear();
  });
});
