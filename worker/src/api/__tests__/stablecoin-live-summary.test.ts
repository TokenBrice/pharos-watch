import { expectHeaders, expectNoStore } from "./p4-route-response.test-support";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { getPublicApiAccess, getSiteDataAccess } from "@shared/lib/api-endpoints/validation";
import { projectStablecoinLiveSummary as project } from "@shared/lib/stablecoin-live-summary";
import { StablecoinDetailResponseSchema, type StablecoinDetailResponse } from "@shared/types/supply";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/windows.generated";
import { isEarlierSupplyPerimeter } from "@shared/lib/supply-perimeter-changes";
import { StablecoinLiveSummarySchema } from "@shared/types/stablecoin-live-summary";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { resolveRoute } from "../../router";
import { resolveStablecoinDetail } from "../stablecoin-detail";
import { handleStablecoinLiveSummary } from "../stablecoin-live-summary";

vi.mock("../stablecoin-detail", () => ({ resolveStablecoinDetail: vi.fn() }));

const NOW = 1_794_565_800;
const DAY = 86_400;
const db = mockD1([]);
const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
const history = [0, 1, 7, 30].map((days) => ({
  date: NOW - days * DAY,
  totalCirculatingUSD: { peggedUSD: 200 - days },
  totalCirculating: { peggedUSD: 100 - days },
}));
const fixtures: { name: string; detail: StablecoinDetailResponse }[] = [
  { name: "NAV", detail: { price: 1.12, priceSource: "protocol-redeem", priceObservedAt: NOW - 120,
    currentCirculatingUSD: { peggedUSD: 224 }, currentSupplyObservedAt: NOW - 600, tokens: history } },
  { name: "non-dollar native supply", detail: { price: 1.18, priceSource: "coingecko",
    priceUpdatedAt: NOW - 120, tokens: history.map((row) => ({ ...row, totalCirculatingUSD: undefined,
      totalCirculating: { peggedEUR: row.totalCirculating.peggedUSD } })) } },
  { name: "commodity", detail: { price: 4_000, priceSource: "coingecko", priceConfidence: "high",
    priceObservedAt: NOW - 90, priceUpdatedAt: NOW - 60, priceSyncedAt: NOW - 30,
    tokens: history.map((row) => ({ ...row, totalCirculatingUSD: { peggedGOLD: row.totalCirculatingUSD.peggedUSD * 4_000 },
      totalCirculating: { peggedGOLD: row.totalCirculating.peggedUSD } })) } },
  { name: "quarantined supply", detail: { price: 1, priceSource: "coingecko", tokens: history,
    currentSupplyUnavailableReason: "supply-chain-dropout", currentCirculatingUSD: {} } },
  { name: "restored supply", detail: { price: 2, priceSource: "coingecko", tokens: history,
    currentCirculatingUSD: { peggedUSD: 400 }, currentSupplyObservedAt: NOW, currentSupplyRestored: true } },
  { name: "missing clocks", detail: { price: null, currentCirculatingUSD: { peggedUSD: 0 } } },
  { name: "nominal reference", detail: { price: 1, priceSource: "protocol-par", priceObservedAtMode: "nominal_reference",
    nominalPriceReference: { price: 1, source: "protocol-par", mode: "nominal_reference" }, tokens: history } },
];

const resolveDetail = vi.mocked(resolveStablecoinDetail);
const live = (id = "usdt-tether") => handleStablecoinLiveSummary(db, id, ctx);

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  resolveDetail.mockReset();
});
afterEach(() => vi.restoreAllMocks());

function resolved(detail: unknown, headers: Record<string, string> = {}) {
  return { detail, status: 200, statusText: "", headers: new Headers({
    "Cache-Control": "public, max-age=10, s-maxage=240",
    "X-Data-Updated-At": String(NOW - 60), "X-Data-Age": "60", ...headers,
  }) };
}

describe("site-only stablecoin live summary", () => {
  it("distinguishes an explicit unavailable current overlay from provider-only history and observed zero", () => {
    const detail = { price: 2, priceSource: "coingecko", tokens: history };
    expect(project(detail)).toMatchObject({
      circulating: { peggedUSD: 200 }, circulatingPrevDay: { peggedUSD: 199 },
      circulatingPrevWeek: { peggedUSD: 193 }, circulatingPrevMonth: { peggedUSD: 170 },
      supplyObservedAt: NOW, nativeSupply: { current: 100, prevWeek: 93, prevMonth: 70 },
    });
    expect(project(detail, "usdf-falcon")).toEqual(project(detail));
    const unavailable = project({ ...detail, currentCirculatingUSD: {} });
    expect(unavailable.circulating).toEqual({});
    expect(unavailable.circulatingPrevDay).toEqual({});
    expect(unavailable.circulatingPrevWeek).toEqual({});
    expect(unavailable.circulatingPrevMonth).toEqual({});
    expect(unavailable).toMatchObject({
      supplyObservedAt: null, nativeSupply: { current: null, prevWeek: null, prevMonth: null },
    });
    expect(project({ ...detail, currentCirculatingUSD: { peggedUSD: 0 }, currentCirculatingNative: 0, currentSupplyObservedAt: NOW }))
      .toMatchObject({ circulating: { peggedUSD: 0 }, supplyObservedAt: NOW, nativeSupply: { current: 0 } });
  });

  describe("Lorenzo sUSD1+ cutover at 2026-12-28T20:00:00Z (DEC-20261228-22)", () => {
    const ID = "susd1plus-lorenzo", CUTOVER = 1_798_488_000;
    // CoinGecko's cap history, one row a day at midnight, stalled at $78.05M.
    const midnight = CUTOVER - (CUTOVER % DAY);
    const tokens = Array.from({ length: 32 }, (_, days) => ({
      date: midnight - days * DAY, totalCirculatingUSD: { peggedUSD: 78_048_119 }, totalCirculating: { peggedUSD: 77_350_000 },
    }));
    const at = (observedAt: number, supplySource: string, usd: number) => project({
      price: 1.035, priceSource: "protocol-redeem", tokens, tokensSource: "coingecko-market-cap",
      currentCirculatingUSD: { peggedUSD: usd }, currentCirculatingNative: 77_270_000,
      currentSupplySource: supplySource, currentSupplyObservedAt: observedAt,
    } as StablecoinDetailResponse, ID, observedAt);

    it.each(["2026-12-28T20:00:00Z", "2026-12-28T20:15:00Z", "2026-12-28T21:15:00Z"])(
      "fences a native publication at %s from CoinGecko history", (clock) => {
        const observedAt = Date.parse(clock) / 1000;
        expect(at(observedAt, "onchain-total-supply", 80_020_000)).toMatchObject({
          circulating: { peggedUSD: 80_020_000 }, circulatingPrevWeek: {}, circulatingPrevMonth: {},
          nativeSupply: { current: 77_270_000, prevWeek: null, prevMonth: null },
        });
        expect(isEarlierSupplyPerimeter(ID, observedAt)).toBe(false);
        expect(getMethodologyVersionAt("pricing-pipeline", observedAt)).toBe("7.81");
      });

    it.each([CUTOVER - 1, Date.parse("2026-12-23T06:47:13Z") / 1000])("keeps an observation at %s before the cutover", (observedAt) => {
      expect(isEarlierSupplyPerimeter(ID, observedAt)).toBe(true);
      expect(getMethodologyVersionAt("pricing-pipeline", observedAt)).not.toBe("7.81");
      expect(at(observedAt, "onchain-total-supply", 78_048_119).circulatingPrevWeek).toEqual({ peggedUSD: 78_048_119 });
    });
  });

  it("derives legacy native checkpoints from the observed current valuation and token history", () => {
    const detail = { currentCirculatingUSD: { peggedEUR: 300 }, currentSupplyObservedAt: NOW, price: 1.5,
      priceSource: "coingecko", tokens: history };
    expect(project(detail).nativeSupply).toEqual({ current: 200, prevWeek: 93, prevMonth: 70 });
    expect(project({ ...detail, currentCirculatingNative: null }).nativeSupply.current).toBeNull();
  });

  it.each([1_125_868.04, null])("uses the BRLm producer quantity %s with an independent display price", (native) => {
    const detail = {
      currentCirculatingUSD: { peggedREAL: 201_972.94022000663 },
      currentCirculatingNative: native,
      price: 0.17743848100793938,
      priceSource: "coingecko",
    };
    expect(project(detail, "brlm-mento").nativeSupply.current).toBe(native);
  });

  it.each(fixtures)("matches the shared client projector for $name without history transport", async ({ name, detail }) => {
    const id = name === "restored supply" ? "gho-aave" : "usdt-tether";
    const full = resolved(detail);
    full.headers.set("Content-Length", "190575");
    resolveDetail.mockResolvedValue(full);
    const response = await handleStablecoinLiveSummary(db, id, ctx, "provider-key");
    const text = await response.text();
    const { _meta, ...summary } = JSON.parse(text);
    expect(summary).toEqual(JSON.parse(JSON.stringify(project(StablecoinDetailResponseSchema.parse(detail), id))));
    expect(StablecoinLiveSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary).not.toHaveProperty("tokens");
    expect(new TextEncoder().encode(text).length).toBeLessThan(2_048);
    expect(_meta).toMatchObject({ updatedAt: NOW - 60, ageSeconds: 60, status: "fresh",
      freshBudgetSec: 4_800, degradedBudgetSec: 7_200 });
    expectHeaders(response, {
      "X-Data-Updated-At": String(NOW - 60),
      "Cache-Control": "public, max-age=10, s-maxage=240",
      "Content-Length": null,
    });
    expect(resolveStablecoinDetail).toHaveBeenCalledExactlyOnceWith(db, id, ctx, "provider-key");
  });

  it.each([-1, NaN, Infinity, Number.MAX_VALUE, 50])("withholds malformed or earlier EURQ checkpoints (%s), without older-row rescue", (value) => {
    const id = value === 50 ? "eurq-quantoz" : "";
    const buckets = { peggedUSD: value, peggedEUR: value };
    const tokens = [0, 1, 7, 30].flatMap((days) => [
      { date: NOW - days * DAY - 1, totalCirculatingUSD: { peggedUSD: 50 }, totalCirculating: { peggedUSD: 25 } },
      { date: NOW - days * DAY, totalCirculatingUSD: days === 0 && id ? { peggedUSD: -1 } : buckets, totalCirculating: days === 0 && id ? { peggedUSD: -1 } : buckets },
    ]);
    const summary = project({ price: 2, priceSource: "coingecko", tokens }, id);
    expect([summary.circulating, summary.circulatingPrevDay, summary.circulatingPrevWeek, summary.circulatingPrevMonth])
      .toEqual([{}, {}, {}, {}]);
    expect(summary).toMatchObject({
      circulating: {}, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {},
      nativeSupply: { current: null, prevWeek: null, prevMonth: null },
    });
    const canonical = project({
      price: 2, priceSource: "coingecko", tokens,
      currentCirculatingUSD: { peggedUSD: 100 }, currentCirculatingNative: 50, currentSupplyObservedAt: NOW,
      currentCirculatingPrevDayUSD: id ? {} : buckets,
    }, id);
    expect([canonical.circulatingPrevDay, canonical.circulatingPrevWeek, canonical.circulatingPrevMonth]).toEqual([{}, {}, {}]);
    expect(canonical).toMatchObject({
      circulating: { peggedUSD: 100 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {},
      nativeSupply: { current: 50, prevWeek: null, prevMonth: null },
    });
  });

  const zeroCheckpoints = {
    circulating: { peggedUSD: 0 }, circulatingPrevDay: { peggedUSD: 0 },
    circulatingPrevWeek: { peggedUSD: 0 }, circulatingPrevMonth: { peggedUSD: 0 },
    nativeSupply: { current: 0, prevWeek: 0, prevMonth: 0 },
  };

  it("preserves measured zero at every selected checkpoint, including legacy previous-day supply", () => {
    const tokens = [0, 1, 7, 30].map((days) => ({
      date: NOW - days * DAY, totalCirculatingUSD: { peggedUSD: 0 }, totalCirculating: { peggedUSD: 0 },
    }));
    expect(project({ tokens })).toMatchObject(zeroCheckpoints);
    expect(project({
      tokens, price: 2, priceSource: "coingecko", currentCirculatingUSD: { peggedUSD: 0 }, currentCirculatingNative: 0,
      currentSupplyObservedAt: NOW, currentCirculatingPrevDayUSD: { peggedUSD: 0 },
    })).toMatchObject(zeroCheckpoints);
  });

  it("rejects negative and non-finite USD/native output checkpoints while admitting zero and unavailable values", () => {
    const summary = project({});
    for (const value of [-1, NaN, Infinity, -Infinity]) {
      for (const field of ["circulating", "circulatingPrevDay", "circulatingPrevWeek", "circulatingPrevMonth"]) {
        expect(StablecoinLiveSummarySchema.safeParse({ ...summary, [field]: { peggedUSD: value } }).success).toBe(false);
      }
      for (const field of ["current", "prevWeek", "prevMonth"]) {
        expect(StablecoinLiveSummarySchema.safeParse({
          ...summary, nativeSupply: { ...summary.nativeSupply, [field]: value },
        }).success).toBe(false);
      }
    }
    expect(StablecoinLiveSummarySchema.safeParse(summary).success).toBe(true);
    expect(StablecoinLiveSummarySchema.safeParse({ ...summary, ...zeroCheckpoints }).success).toBe(true);
  });

  it("serves unavailable historical USD supply instead of negative live-summary values", async () => {
    resolveDetail.mockResolvedValue(resolved({
      currentCirculatingUSD: { peggedUSD: 100 }, currentSupplyObservedAt: NOW,
      currentCirculatingPrevDayUSD: { peggedUSD: -1 },
      tokens: [{ date: NOW - 7 * DAY, totalCirculatingUSD: { peggedUSD: -1 } }],
    }));
    const response = await live();
    expect(response.status).toBe(200);
    const summary = await response.json() as Record<string, unknown>;
    expect(summary.circulating).toEqual({ peggedUSD: 100 });
    expect([summary.circulatingPrevDay, summary.circulatingPrevWeek, summary.circulatingPrevMonth]).toEqual([{}, {}, {}]);
  });

  const eurDetail = (): StablecoinDetailResponse => ({
    currentCirculatingUSD: { peggedEUR: 110_000_000 }, currentSupplyObservedAt: NOW, currentSupplySource: "onchain-circulating-supply",
    tokens: [
      { date: NOW - 7 * DAY, totalCirculatingUSD: { peggedEUR: 91_000_000 } },
      { date: NOW - 30 * DAY, totalCirculatingUSD: { peggedEUR: 85_000_000 } },
    ],
  });

  it("withholds rejected weekly and monthly USD checkpoints even when detail history has values", async () => {
    const detail = { ...eurDetail(), currentCirculatingPrevDayUSD: { peggedEUR: 100_000_000 } };
    expect(project(detail, "eurc-circle")).toMatchObject({
      circulatingPrevWeek: { peggedEUR: 91_000_000 }, circulatingPrevMonth: { peggedEUR: 85_000_000 },
    });
    const supplyChangeBaselines = {
      day: { observedAt: NOW - DAY, circulatingUsd: 100_000_000, circulatingNative: null },
      week: null, month: null,
    };
    resolveDetail.mockResolvedValue(resolved({ ...detail, supplyChangeBaselines }));
    const response = await live("eurc-circle");
    expect(response.status).toBe(200);
    const summary = StablecoinLiveSummarySchema.parse(await response.json());
    expect(summary).toMatchObject({
      circulating: { peggedEUR: 110_000_000 }, circulatingPrevDay: { peggedEUR: 100_000_000 },
      supplyChangeBaselines,
    });
    expect([summary.circulatingPrevWeek, summary.circulatingPrevMonth]).toEqual([{}, {}]);
  });

  it("distinguishes a refused window from an omitted window or a failed assessment", () => {
    const detail = eurDetail();
    expect(project({ ...detail, supplyChangeBaselines: { week: null } }, "eurc-circle"))
      .toMatchObject({ circulatingPrevWeek: {}, circulatingPrevMonth: { peggedEUR: 85_000_000 } });
    expect(project({ ...detail, supplyChangeBaselines: {} }, "eurc-circle"))
      .toMatchObject({ circulatingPrevWeek: {}, circulatingPrevMonth: {} });
  });

  it("uses supplyChangeBaselines native anchors for native-supply sources without altering provider-history coins", async () => {
    // EURS has no reviewed native plan, so every native source is admitted (state-clocked plans admit only onchain-*).
    const postCutover = Date.parse("2026-12-10T12:00:00Z") / 1000;
    const providerTokens = [
      { date: postCutover - 7 * DAY, totalCirculatingUSD: { peggedEUR: 498_000_000 }, totalCirculating: { peggedEUR: 455_654_193 } },
      { date: postCutover - 30 * DAY, totalCirculatingUSD: { peggedEUR: 490_000_000 }, totalCirculating: { peggedEUR: 450_000_000 } },
    ];
    const native = (currentSupplySource: string, supplyChangeBaselines?: StablecoinDetailResponse["supplyChangeBaselines"]) => project({
      currentCirculatingUSD: { peggedEUR: 502_000_000 }, currentCirculatingNative: 459_466_721, currentSupplyObservedAt: postCutover,
      tokens: providerTokens, currentSupplySource, ...(supplyChangeBaselines && { supplyChangeBaselines }) }, "eurs-stasis").nativeSupply;
    const week = (circulatingUsd: number, circulatingNative: number | null) => ({ observedAt: postCutover - 7 * DAY, circulatingUsd, circulatingNative });
    for (const source of ["onchain-circulating-supply", "onchain-total-supply", "zephyr-scanner"] as const) {
      expect(native(source, { week: week(502_000_000, 459_000_000), month: null })).toEqual({ current: 459_466_721, prevWeek: 459_000_000, prevMonth: null });
      expect(native(source, { week: week(0, 0) })).toEqual({ current: 459_466_721, prevWeek: 0, prevMonth: null });
      expect(native(source)).toEqual({ current: 459_466_721, prevWeek: null, prevMonth: null });
    }
    // 2026-12-23: CoinGecko counts JPYC's issuer wallets; SBC really moved.
    // A response cached before the field existed follows the coin's own detail provider.
    for (const [id, tokensSource, current, week, month, last, kept] of [
      ["jpyc-jpyc", "coingecko-market-cap", 2_308_150_532, 14_075_482_436, 12_975_482_436, 12_975_482_436, false],
      ["jpyc-jpyc", undefined, 2_308_150_532, 14_075_482_436, 12_975_482_436, 12_975_482_436, false],
      ["audf-forte", "coingecko-market-cap", 5_401_357, 5_250_357, 5_250_355, 5_250_357, true],
      ["sbc-brale", "defillama", 19_222_850, 8_885_239, 10_822_768, 14_254_976, true],
      ["sbc-brale", undefined, 19_222_850, 8_885_239, 10_822_768, 14_254_976, true],
    ] as const) {
      resolveDetail.mockResolvedValue(resolved({
        currentCirculatingUSD: { peggedVAR: 1 }, currentCirculatingNative: current, currentSupplyObservedAt: NOW, tokensSource,
        tokens: [[30, month], [7, week], [0, last]].map(([days, native]) => ({ date: NOW - days! * DAY, totalCirculating: { peggedVAR: native! } })),
      }));
      expect(await (await live(id)).json(), id).toMatchObject({ nativeSupply: { current, prevWeek: kept ? week : null, prevMonth: kept ? month : null } });
    }
    // Non-native provider sources carrying partial/null baselines keep same-producer token history.
    for (const source of ["defillama", "coingecko-fallback"] as const) {
      expect(native(source, { week: week(498_000_000, null), month: null })).toEqual({ current: 459_466_721, prevWeek: 455_654_193, prevMonth: 450_000_000 });
    }
  });

  it.each([
    [60, "stale", "stale", "detail-refresh-failed"],
    [60, "stale", "stale", "unspecified-stale", false],
    [5_400, "degraded", "degraded", "outside-freshness-budget"],
    [7_201, "fresh", "stale", "outside-freshness-budget"],
    [-61, "fresh", "degraded", "future-timestamp"],
  ] as const)("at age %is resolves %s as %s with %s", async (
    age, upstream, status, reason, hasUpstreamReason: boolean = true,
  ) => {
    const warning = upstream !== "fresh" && '110 - "Detail refresh failed"';
    const updatedAt = NOW - age;
    resolveDetail.mockResolvedValue(resolved({}, {
      "X-Data-Updated-At": String(updatedAt), "X-Data-Age": String(Math.max(0, age)),
      "X-Data-Freshness": upstream,
      ...(hasUpstreamReason && { "X-Data-Freshness-Reason": warning ? "detail-refresh-failed" : "detail-cache-current" }),
      ...(warning && { "Cache-Control": "no-store", Warning: warning }),
    }));
    const response = await live();
    expectHeaders(response, {
      "X-Data-Freshness": status,
      "X-Data-Freshness-Reason": reason,
    });
    if (warning) expectNoStore(response);
    expect(await response.json()).toMatchObject({ _meta: { updatedAt, status,
      freshBudgetSec: 4_800, degradedBudgetSec: 7_200, ...(warning && { warning }) } });
  });

  it.each([null, "bad-clock", "0"])("does not manufacture a producer timestamp from %s", async (clock) => {
    const full = resolved({});
    if (clock === null) full.headers.delete("X-Data-Updated-At");
    else full.headers.set("X-Data-Updated-At", clock);
    resolveDetail.mockResolvedValue(full);
    const response = await live();
    expect(await response.json()).toMatchObject({ _meta: { updatedAt: null, ageSeconds: null, status: "unknown",
      reason: "producer-timestamp-unavailable" } });
    expectNoStore(response);
  });

  it("retains body producer provenance ahead of newer HTTP clocks", async () => {
    const originalMeta = { updatedAt: NOW - 8_000, ageSeconds: 8_000, status: "stale",
      assessedAt: NOW, freshBudgetSec: 4_800, degradedBudgetSec: 7_200 };
    resolveDetail.mockResolvedValue(resolved({ _meta: originalMeta }, { "Cache-Control": "no-store" }));
    const response = await live();
    expect(await response.json()).toMatchObject({ _meta: originalMeta });
  });

  it.each([404, 503])("passes through a %i detail refusal", async (status) => {
    const unavailable = Response.json({ error: "Detail unavailable" }, { status });
    resolveDetail.mockResolvedValue(unavailable);
    expect(await live("bfusd-binance")).toBe(unavailable);
  });

  it.each([[{ price: "invalid" }, "data"], [undefined, "JSON"]] as const)("fails closed on %j", async (detail, kind) => {
    resolveDetail.mockResolvedValue(resolved(detail));
    const response = await live();
    expect(response.status).toBe(502);
    expectNoStore(response);
    expect(await response.json()).toEqual({ error: `Invalid stablecoin detail ${kind}` });
  });

  it("registers only the credentialed website read, with canonical path and GET gating", () => {
    const path = API_PATHS.stablecoinLiveSummary("usdt-tether");
    expect(getPublicApiAccess(path)).toBe("site-only");
    expect(getSiteDataAccess(path)).toBe("allowed");
    const resolved = resolveRoute(new URL(`https://site-api.pharos.watch${path}`), "GET");
    expect(resolved?.routeMatch).toMatchObject({ methods: ["GET"], dependencies: ["coingeckoApiKey"] });
    expect(resolveRoute(new URL(`https://site-api.pharos.watch${path}`), "POST")?.methodValidation).toMatchObject({ allowedMethods: ["GET"] });
  });
});
