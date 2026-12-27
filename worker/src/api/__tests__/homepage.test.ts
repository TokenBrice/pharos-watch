import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { jsonResponse } from "@shared/test-utils/mock-fetch";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { buildLiveHomepageHeroSnapshot } from "@shared/lib/homepage-hero-snapshot";
import { buildTotalMcapChartRows, TOTAL_MCAP_COHORT_IDS } from "@shared/lib/total-mcap-chart";
import { StablecoinChartResponseSchema } from "@shared/types/supply";
import { HomepageHistorySchema, HomepageSnapshotSchema } from "@shared/types/homepage";
import { handleHomepageHistory, handleHomepageSnapshot } from "../homepage";
import { conditionalGetResponse, scopeResponseEtag } from "../../lib/api-response";
import { readEdgeCache } from "../../handlers/http/edge-cache";

const fixture = readGzipJsonFixture<{ chartPoints: unknown; histories: Parameters<typeof buildTotalMcapChartRows>[1] }>(
  new URL("../../../../shared/test-utils/fixtures/hero-chart-oct10.json.gz", import.meta.url),
);
const owners = vi.hoisted(() => ({ stablecoins: vi.fn(), charts: vi.fn(), supply: vi.fn(), psi: vi.fn(), peg: vi.fn(), flows: vi.fn(), blacklist: vi.fn() }));
vi.mock("../cache-handlers", () => ({ handleStablecoins: owners.stablecoins, handleStablecoinCharts: owners.charts }));
vi.mock("../supply-history", () => ({ handleSupplyHistory: owners.supply }));
vi.mock("../peg-summary", () => ({ handlePegSummary: owners.peg }));
vi.mock("../stability-index", () => ({ handleStabilityIndex: owners.psi }));
vi.mock("../mint-burn-flows", () => ({ handleMintBurnFlows: owners.flows }));
vi.mock("../../lib/blacklist-summary-service", () => ({ handleBlacklistSummary: owners.blacklist }));

const now = 1_800_000_000;
const method = { version: "1.0", versionLabel: "v1.0", currentVersion: "1.0", currentVersionLabel: "v1.0", changelogPath: "/methodology/", asOf: now, isCurrent: true };
const data = { peggedAssets: [makeStablecoin({ id: "usdt-tether", circulating: { peggedUSD: 100 } })] };
const current = { score: 80, band: "STEADY", avg24h: 91.9, avg24hBand: "BEDROCK", components: { severity: 0, breadth: 0, trend: 0 }, computedAt: now, methodologyVersion: "1.0" };
const pegBody = (summary: Record<string, unknown> = {}) => ({
  coins: [],
  summary: { activeDepegCount: 2, medianDeviationBps: null, worstCurrent: null, coinsAtPeg: 0, totalTracked: 0, depegEventsToday: 0, depegEventsYesterday: 0, ...summary },
  methodology: method,
});
const res = (body: unknown, updatedAt: number | null = now, warning?: string) => jsonResponse(body, 200, {
  ...(updatedAt === null ? {} : { "X-Data-Updated-At": String(updatedAt) }),
  ...(warning ? { Warning: warning } : {}),
});
const flowsBody = { gauge: { score: 12, band: "MINTING", intensitySemantics: "signed-v2", flightToQuality: null, flightIntensity: null, trackedCoins: 1, trackedMcapUsd: 100 }, coins: [], hourly: [], updatedAt: now };
const blBody = { stats: { recentFreezeCount24h: 3 } };
const historyDb = () => mockD1([{ match: "cache", rows: [], first: { value: JSON.stringify({ snapshotDate: now }), updated_at: now } }]);
const snap = (db = mockD1()) => handleHomepageSnapshot(db);
const parseSnap = async (r: Response) => HomepageSnapshotSchema.parse(await r.json());

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  owners.stablecoins.mockImplementation(async () => res(data));
  owners.charts.mockImplementation(async () => res(fixture.chartPoints));
  owners.supply.mockImplementation(async (_db, url: URL) => {
    const id = url.searchParams.get("stablecoin");
    const entry = Object.entries(TOTAL_MCAP_COHORT_IDS).find(([, v]) => v === id);
    return res(entry ? fixture.histories[`${entry[0]}History` as keyof typeof fixture.histories] : null);
  });
  owners.psi.mockImplementation(async () => res({ current, history: [], methodology: method }));
  owners.peg.mockImplementation(async () => res(pegBody()));
  owners.flows.mockImplementation(async () => res(flowsBody));
  owners.blacklist.mockImplementation(async () => res(blBody));
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe("joined homepage history", () => {
  it("matches the former five-input browser computation and retains aggregate on failed cohorts", async () => {
    const db = historyDb();
    const body = HomepageHistorySchema.parse(await (await handleHomepageHistory(db)).json());
    expect(db.getHistory()).toHaveLength(1);
    expect(body.rows).toEqual(buildTotalMcapChartRows(StablecoinChartResponseSchema.parse(fixture.chartPoints), fixture.histories));
    expect([owners.charts.mock.calls.length, owners.supply.mock.calls.length]).toEqual([1, 4]);
    for (const [, url, marker] of owners.supply.mock.calls) {
      expect([url.searchParams.get("days"), marker.snapshotDate]).toEqual(["5000", now]);
    }

    owners.supply.mockRejectedValue(new Error("read failed"));
    const failed = await handleHomepageHistory(historyDb()), fBody = HomepageHistorySchema.parse(await failed.json());
    expect(fBody.rows).toEqual(buildTotalMcapChartRows(StablecoinChartResponseSchema.parse(fixture.chartPoints), { usdtHistory: null, usdcHistory: null, usdsHistory: null, daiHistory: null }));
    expect(fBody.sources.usdt).toMatchObject({ updatedAt: null, status: "unknown", reason: "source-read-failed" });
    expect(failed.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("compact homepage snapshot", () => {
  it("projects market/PSI/incidents/pulse, handles failed lanes, missing clocks, warnings, FTQ stripping, and partial flow subtotals", async () => {
    const body = await parseSnap(await snap());
    expect([body.market.data, body.psi.data, body.incidents.data]).toEqual([buildLiveHomepageHeroSnapshot(data, now), { score: 91.9, band: "BEDROCK", computedAt: now }, { activeDepegCount: 2 }]);
    expect(body.pulse).toMatchObject({ activeDepegs: { activeCount: 2 }, mintBurn: { data: { band: "MINTING", has24hActivity: null, netFlow24hUsd: null } }, freezable: { freezeCount24h: 3 } });
    for (const lane of [body.market, body.psi, body.incidents]) expect(lane.meta).toMatchObject({ updatedAt: now, assessedAt: now, status: "fresh" });
    expect(body.market.meta.freshBudgetSec).toBeGreaterThan(0);

    // Irrelevant FTQ advisory does not degrade pulse or force no-store; partial subtotal stays labeled and unknown activity stays null.
    const c1 = { stablecoinId: "usdt-tether", symbol: "USDT", pressureShiftScore: null, pressureShiftState: "nr", netFlowDirection24h: null, has24hActivity: true, gaugeWeightUsd: 900, netFlow24hUsd: 100, mintVolume24hUsd: 100, burnVolume24hUsd: 0, mintCount24h: 1, burnCount24h: 0, netFlow7dUsd: 100, netFlow30dUsd: 100, netFlow90dUsd: 100, baselineDailyNetUsd: 0, baselineDailyAbsUsd: 0, baselineDataDays: 0, largestEvent24h: null, coverage: { startBlock: 1, lastSyncedBlock: 2, lagBlocks: 0, historyStartAt: now, has24hWindow: true, has30dWindow: false, has90dWindow: false, isPartial: false, status: "full" } };
    const c2 = { ...c1, stablecoinId: "usdc-circle", symbol: "USDC", gaugeWeightUsd: 100, has24hActivity: null, netFlow24hUsd: null, mintVolume24hUsd: 0, mintCount24h: 0 };
    owners.flows.mockImplementationOnce(async () => res({ ...flowsBody, coins: [c1, c2] }, now, '199 - "Flight-to-quality classification is unavailable because the Safety Score source is outside its 2h freshness budget (source-stale)."'));
    const ftqRes = await snap(), ftq = await parseSnap(ftqRes);
    expect([ftqRes.headers.get("Cache-Control")?.includes("s-maxage="), ftq.pulse?.mintBurn.meta.status, ftq.pulse?.mintBurn.meta.warning]).toEqual([true, "fresh", null]);
    expect(ftq.pulse?.mintBurn.data).toMatchObject({ netFlow24hUsd: null, netFlow24hSubtotal: { valueUsd: 100, included: 1, total: 2 }, has24hActivity: true });
    owners.flows.mockImplementationOnce(async () => res({ ...flowsBody, coins: [c2] }, now, '199 - "Mint/burn scan lag"'));
    const lagRes = await snap(), lag = await parseSnap(lagRes);
    expect([lagRes.headers.get("Cache-Control"), lag.pulse?.mintBurn.meta.status, lag.pulse?.mintBurn.data?.has24hActivity]).toEqual(["no-store", "degraded", null]);

    owners.peg.mockRejectedValueOnce(new Error("D1")); owners.blacklist.mockRejectedValueOnce(new Error("bl"));
    const failRes = await snap(), fail = await parseSnap(failRes);
    expect([fail.market.data?.totalUsd, fail.psi.data?.score, fail.pulse?.freezable.freezeCount24h, failRes.headers.get("Cache-Control")]).toEqual([100, 91.9, null, "no-store"]);
    expect(fail.incidents).toMatchObject({ data: null, meta: { updatedAt: null, status: "unknown", reason: "source-read-failed" } });

    owners.stablecoins.mockImplementationOnce(async () => res(data, null));
    expect(await parseSnap(await snap())).toMatchObject({ market: { data: { totalUsd: 100, asOfISO: null }, meta: { updatedAt: null, ageSeconds: null, status: "unknown", reason: "missing-timestamp" } } });

    owners.psi.mockImplementationOnce(async () => res({ current: { ...current, computedAt: now - 86400 }, history: [], methodology: method }));
    owners.peg.mockImplementationOnce(async () => res(pegBody({ activeDepegCount: 0 }), now, '199 - "retained analytics"'));
    expect(await parseSnap(await snap())).toMatchObject({
      psi: { meta: { updatedAt: now - 86400, status: "stale", reason: "stale-generation" } },
      incidents: { data: { activeDepegCount: 0 }, meta: { status: "degraded", reason: "source-warning" } },
    });
  });

  it("forwards coherent incident horizon splits, drops bad splits, and shares one canonical stablecoins read", async () => {
    owners.peg.mockImplementationOnce(async () => res(pegBody({ activeDepegCount: 17, recentActiveDepegCount: 4, longRunningActiveDepegCount: 13 })));
    expect((await parseSnap(await snap())).incidents.data).toEqual({ activeDepegCount: 17, recentActiveDepegCount: 4, longRunningActiveDepegCount: 13 });
    for (const bad of [{ recentActiveDepegCount: 4, longRunningActiveDepegCount: 10 }, { recentActiveDepegCount: 4 }, { longRunningActiveDepegCount: 13 }, { recentActiveDepegCount: -1, longRunningActiveDepegCount: 18 }]) {
      owners.peg.mockImplementationOnce(async () => res({ ...pegBody({ activeDepegCount: 17, ...bad }), openIncidents: { "usdt-tether": { eventId: "bad" } } }));
      expect(await parseSnap(await snap())).toMatchObject({ market: { data: { totalUsd: 100 } }, psi: { data: { score: 91.9 } }, incidents: { data: { activeDepegCount: 17 }, meta: { status: "fresh" } } });
    }
    owners.peg.mockImplementationOnce(async () => res({ ...pegBody(), coins: "invalid" }));
    expect((await parseSnap(await snap())).incidents).toMatchObject({ data: null, meta: { status: "unknown", reason: "invalid-source-payload" } });
    owners.peg.mockImplementationOnce(async () => res({ ...pegBody(), summary: null }));
    expect((await parseSnap(await snap())).incidents).toMatchObject({ data: null, meta: { status: "degraded", reason: "incident-summary-unavailable" } });

    const [cache, peg] = await Promise.all([vi.importActual<typeof import("../cache-handlers")>("../cache-handlers"), vi.importActual<typeof import("../peg-summary")>("../peg-summary")]);
    owners.stablecoins.mockImplementation(cache.handleStablecoins);
    owners.peg.mockImplementation(peg.handlePegSummary);
    const row = { value: JSON.stringify({ ...data, fxFallbackRates: { EUR: "x" } }), updated_at: now };
    const db = mockD1([{ match: "cache", matchBinds: ["stablecoins"], rows: [row], first: row }, ...["cache", "depeg", "dex_prices", "supply_history"].map((match) => ({ match, rows: [], first: null }))]);
    const parse = vi.spyOn(JSON, "parse");
    expect(await parseSnap(await snap(db))).toMatchObject({ market: { data: null, meta: { reason: "source-http-503" } }, incidents: { data: { activeDepegCount: 0 }, meta: { reason: null } } });
    expect([db.getHistory().filter(({ sql, binds }) => sql.startsWith("SELECT value") && binds[0] === "stablecoins").length, parse.mock.calls.filter(([t]) => t === row.value).length]).toEqual([1, 1]);
  });
});

describe("composed homepage cache deadlines", () => {
  it.each(["snapshot", "history"] as const)("never renews %s producer deadline and avoids caching expired compositions", async (kind) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const handler = kind === "snapshot" ? handleHomepageSnapshot : handleHomepageHistory;
    const payload: unknown = await (await handler(historyDb())).json();
    const metas = kind === "snapshot"
      ? (({ market, psi, incidents, pulse }) => [market.meta, psi.meta, incidents.meta, ...(pulse ? [pulse.mintBurn.meta, pulse.freezable.blacklistMeta] : [])])(HomepageSnapshotSchema.parse(payload))
      : Object.values(HomepageHistorySchema.parse(payload).sources);
    const budget = Math.min(...metas.map((m) => m.freshBudgetSec));
    (kind === "snapshot" ? owners.stablecoins : owners.charts).mockImplementation(async () => {
      clock.mockReturnValue((now + budget - 1) * 1000);
      return res(kind === "snapshot" ? data : fixture.chartPoints);
    });
    const composed = await handler(historyDb());
    expect([composed.headers.get("Date"), composed.headers.get("Cache-Control")?.includes("s-maxage=1"), composed.headers.has("X-Data-Updated-At")]).toEqual([new Date((now + budget - 1) * 1000).toUTCString(), true, false]);
    clock.mockReturnValue((now + budget + 1) * 1000);
    const dispatched = scopeResponseEtag(composed, `/api/homepage-${kind}`, true);
    expect(dispatched.headers.get("Date")).toBe(composed.headers.get("Date"));
    expect(conditionalGetResponse(new Request(`https://site-api.pharos.watch/api/homepage-${kind}`, { headers: { "If-None-Match": dispatched.headers.get("ETag")! } }), dispatched).status).toBe(200);
    vi.stubGlobal("caches", { default: { match: vi.fn(async () => dispatched) } });
    expect(await readEdgeCache({ skipCache: false, cacheKey: new Request("https://site-api.pharos.watch/api/homepage") })).toBeNull();
    (kind === "snapshot" ? owners.stablecoins : owners.charts).mockImplementation(async () => {
      clock.mockReturnValue((now + 100_000) * 1000);
      return res(kind === "snapshot" ? data : fixture.chartPoints);
    });
    expect((await handler(historyDb())).headers.get("Cache-Control")).toBe("no-store");
  });
});
