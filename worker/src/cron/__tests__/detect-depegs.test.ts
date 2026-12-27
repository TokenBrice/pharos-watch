import { MAX_OPEN_DEPEG_EVENTS as CAP } from "../../lib/depeg-threshold-policy";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMockD1Preset } from "@shared/test-utils/mock-d1";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { seedOpenEvent, seedDexEvidence } from "./detect-depegs.test-support";

const { open: openDb } = setupSqliteFixtures(afterEach);
const mockD1 = createMockD1Preset([
  { match: "FROM cache WHERE key IN", rows: [] },
  { match: "FROM dex_pool_registry", rows: [] },
  { match: "FROM dex_price_challenger_heads_v2", rows: [] },
  { match: "INSERT INTO depeg_pending", rows: [] },
]);

vi.mock("@shared/lib/psi-eligible", () => {
  const list = [
    { id: "usdt-tether", symbol: "USDT", pegType: "peggedUSD", geckoId: "tether", flags: { navToken: false, pegCurrency: "USD" }, commodityOunces: undefined },
    { id: "usdc-circle", symbol: "USDC", pegType: "peggedUSD", geckoId: "usd-coin", flags: { navToken: false, pegCurrency: "USD" }, commodityOunces: undefined },
    { id: "susd-solayer", symbol: "sUSD", pegType: "peggedUSD", flags: { navToken: false, pegCurrency: "USD" } },
    { id: "eurc-circle", symbol: "EUROC", pegType: "peggedEUR", geckoId: "euro-coin", flags: { navToken: false, pegCurrency: "EUR" }, commodityOunces: undefined },
    { id: "brz-transfero", symbol: "BRZ", pegType: "peggedREAL", geckoId: "brz", flags: { navToken: false, pegCurrency: "BRL" }, commodityOunces: undefined },
    { id: "a7a5-old-vector", symbol: "A7A5", pegType: "peggedRUB", geckoId: "a7a5", flags: { navToken: false, pegCurrency: "RUB" }, commodityOunces: undefined },
    { id: "nav-token-test", symbol: "NAVT", pegType: "peggedUSD", geckoId: "nav-token", flags: { navToken: true, pegCurrency: "USD" }, commodityOunces: undefined },
    { id: "iron-historical", symbol: "IRON", pegType: "peggedUSD", geckoId: "iron-stablecoin", flags: { navToken: false, pegCurrency: "USD" }, commodityOunces: undefined },
  ];
  return {
    PSI_ELIGIBLE_STABLECOINS: list,
    PSI_ELIGIBLE_META_BY_ID: new Map(list.map((c) => [c.id, c])),
    PSI_HISTORICAL_IDS: new Set(["iron-historical"]),
  };
});

vi.mock("@shared/lib/peg-rates", async (importOriginal) => ({
  ...await importOriginal<typeof import("@shared/lib/peg-rates")>(),
  derivePegRates: (_assets: unknown, _metaById: unknown, fxFallbackRates?: Record<string, number>) => ({
    rates: {
      peggedUSD: 1,
      peggedEUR: fxFallbackRates?.peggedEUR ?? 1.08,
      peggedREAL: fxFallbackRates?.peggedREAL ?? 0.18765951,
      ...(fxFallbackRates?.peggedRUB ? { peggedRUB: fxFallbackRates.peggedRUB } : {}),
    },
    sources: { peggedUSD: "median", peggedEUR: fxFallbackRates?.peggedEUR ? "fx" : "median", peggedREAL: fxFallbackRates?.peggedREAL ? "fx" : "median", peggedRUB: fxFallbackRates?.peggedRUB ? "fallback" : "median" },
    counts: { peggedUSD: 4, peggedEUR: 4, peggedREAL: 2, peggedRUB: 1 },
  }),
  getPegReference: (pegType: string, rates: Record<string, number>) => rates[pegType] ?? 1,
  normalizePegType: (pegType: string | undefined) => pegType,
}));

vi.mock("../../lib/native-peg-quotes", () => ({ fetchCurrentNativePegQuotes: vi.fn(async () => new Map()) }));

import { detectDepegEvents } from "../detect-depegs";
import { referenceState, tradedPair } from "../depeg-detection/__tests__/reference-fixtures";
import { persistFxRateState } from "../../lib/fx-rate-state";
import { fetchCurrentNativePegQuotes } from "../../lib/native-peg-quotes";
import { rowToDepegEvent, type DepegRow } from "../../lib/depeg-helpers";
import { mergeDepegSeconds, mergeUnknownDepegSeconds } from "@shared/lib/peg-utils";

const isCloseEventUpdate = (sql: string) => sql.startsWith("UPDATE depeg_events SET ended_at = ?, recovery_price = ?, close_reason = ?");
const nowSec = () => Math.floor(Date.now() / 1000);

function trackPrepare(db: D1Database): string[] {
  const sqls: string[] = [];
  const orig = db.prepare.bind(db);
  db.prepare = vi.fn((sql: string) => { sqls.push(sql); return orig(sql); }) as typeof db.prepare;
  return sqls;
}

const openRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1, stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below",
  peak_deviation_bps: -220, started_at: nowSec() - 3600, start_price: 0.978, peak_price: 0.978,
  peg_reference: 1, recovery_price: null, ended_at: null, source: "live", ...overrides,
});

const dexRow = (price: number, sources: Array<{ protocol: string; price: number; tvl: number; chain?: string }>, extra: Record<string, unknown> = {}) => {
  const at = nowSec() - 60;
  return {
    stablecoin_id: "usdt-tether", dex_price_usd: price, deviation_from_primary_bps: 0, source_pool_count: 5,
    source_total_tvl: 5_000_000, updated_at: at,
    price_sources_json: JSON.stringify(sources.map((s) => ({ chain: "ethereum", ...s, sourceFamily: s.protocol, observedAt: at, aggregateObservedAt: at }))),
    ...extra,
  };
};

function makeAsset(overrides: {
  id: string; symbol: string; price: number | null; pegType?: string; circulating?: Record<string, number>;
  priceSource?: string; priceConfidence?: "high" | "single-source" | "low" | "fallback";
  priceUpdatedAt?: number; priceObservedAt?: number | null; priceObservedAtMode?: "upstream" | "local_fetch" | "unknown" | null;
  agreeSources?: string[];
}) {
  return {
    id: overrides.id, symbol: overrides.symbol, price: overrides.price,
    priceSource: overrides.priceSource ?? "pyth", priceConfidence: overrides.priceConfidence ?? "single-source",
    priceUpdatedAt: overrides.priceUpdatedAt ?? nowSec(),
    priceObservedAt: "priceObservedAt" in overrides ? overrides.priceObservedAt : nowSec() - 60,
    priceObservedAtMode: overrides.priceObservedAtMode, agreeSources: overrides.agreeSources,
    pegType: overrides.pegType ?? "peggedUSD", circulating: overrides.circulating ?? { ethereum: 50_000_000 },
  };
}

const usdt = (price: number | null, extra: Partial<Parameters<typeof makeAsset>[0]> = {}) =>
  makeAsset({ id: "usdt-tether", symbol: "USDT", price, ...extra });
const usdc = (price: number | null, extra: Partial<Parameters<typeof makeAsset>[0]> = {}) =>
  makeAsset({ id: "usdc-circle", symbol: "USDC", price, ...extra });
const eurc = (price: number | null, extra: Partial<Parameters<typeof makeAsset>[0]> = {}) =>
  makeAsset({ id: "eurc-circle", symbol: "EUROC", pegType: "peggedEUR", price, ...extra });
const brz = (price: number | null, extra: Partial<Parameters<typeof makeAsset>[0]> = {}) =>
  makeAsset({ id: "brz-transfero", symbol: "BRZ", pegType: "peggedREAL", price, ...extra });
const a7a5 = (price: number | null, extra: Partial<Parameters<typeof makeAsset>[0]> = {}) =>
  makeAsset({ id: "a7a5-old-vector", symbol: "A7A5", pegType: "peggedRUB", price, ...extra });
const qAll = (s: ReturnType<typeof openDb>["sqlite"], sql: string) => s.prepare(sql).all();

describe("detectDepegEvents", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-06-18T12:00:00Z"));
    vi.mocked(fetchCurrentNativePegQuotes).mockReset().mockResolvedValue(new Map());
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("persists a traded-pair native hydration quote for an active event without fetching again", async () => {
    const { sqlite, db } = openDb();
    const now = nowSec();
    seedOpenEvent(sqlite, { id: 90738, stablecoin_id: "eurc-circle", symbol: "EURC", peg_type: "peggedEUR", started_at: now - 77 * 86400 });
    const derivation = { kind: "traded-pair" as const, lineage: { venue: "kraken", pair: "EURC/EUR" } };
    vi.mocked(fetchCurrentNativePegQuotes).mockResolvedValueOnce(new Map([["eurc-circle", { stablecoinId: "eurc-circle", geckoId: "euro-coin", pegCurrency: "EUR", vsCurrency: "eur", price: 0.98, updatedAt: now - 60, derivation }]]));
    await detectDepegEvents(db, [makeAsset({ id: "eurc-circle", symbol: "EURC", pegType: "peggedEUR", price: 1.0584, priceConfidence: "high" })]);
    expect(fetchCurrentNativePegQuotes).toHaveBeenCalledTimes(1);
    const row = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get("depeg-native-quote:90738") as { value: string; updated_at: number };
    expect(JSON.parse(row.value)).toEqual({ value: 0.98, observedAt: now - 60, source: "coingecko", derivation });
    expect(row.updated_at).toBe(now - 60);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("depeg-native-indicative:v1:90738")).toBeUndefined();
  });

  it("records a sticky coverage gap for an omitted asset without closing its incident", async () => {
    const { sqlite, db } = openDb();
    const now = nowSec();
    seedOpenEvent(sqlite, { price_coverage_json: JSON.stringify({ intervals: [[now - 900, now]] }), last_trusted_price_at: now });
    for (const off of [900, 3600]) { vi.setSystemTime((now + off) * 1000); await detectDepegEvents(db, []); }
    const event = rowToDepegEvent(sqlite.prepare("SELECT * FROM depeg_events WHERE id = 1").get() as unknown as DepegRow);
    expect(event.endedAt).toBeNull();
    expect(event.priceCoverage).toMatchObject({ lastTrustedObservationAt: now, gapStartedAt: now + 900 });
    expect([mergeDepegSeconds([event], now - 3600, now + 3600), mergeUnknownDepegSeconds([event], now - 3600, now + 3600)]).toEqual([900, 6300]);
  });

  it.each(["invalid-json", '{"intervals":[[200,100]]}'])("continues processing healthy events when another row has malformed coverage: %s", async (malformed) => {
    const { sqlite, db } = openDb();
    const now = nowSec();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    seedOpenEvent(sqlite, { price_coverage_json: malformed });
    seedOpenEvent(sqlite, { id: 2, stablecoin_id: "usdc-circle", symbol: "USDC", price_coverage_json: JSON.stringify({ intervals: [[now - 900, now - 900]], lastObservationKind: "trusted-off-peg" }), last_trusted_price_at: now - 900 });
    await detectDepegEvents(db, [usdt(null), usdc(0.96)]);
    const events = (sqlite.prepare("SELECT * FROM depeg_events ORDER BY id").all() as unknown as DepegRow[]).map(rowToDepegEvent);
    expect([events[0]!.endedAt, mergeDepegSeconds([events[0]!], now - 3600, now), events[1]!.peakDeviationBps, mergeDepegSeconds([events[1]!], now - 3600, now)]).toEqual([null, 0, -400, 900]);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line))).some((r) => r.level === "warn" && r.metadata?.eventId === 1)).toBe(true);
  });

  it("does not repair duplicates or persist candidates when hydration is cancelled", async () => {
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite);
    seedOpenEvent(sqlite, { id: 2, started_at: nowSec() - 7200 });
    const controller = new AbortController();
    const reason = new Error("cancel hydration");
    vi.mocked(fetchCurrentNativePegQuotes).mockImplementationOnce(async () => { controller.abort(reason); return new Map(); });
    await expect(detectDepegEvents(db, [usdt(0.96)], undefined, controller.signal)).rejects.toBe(reason);
    expect(qAll(sqlite, "SELECT id, peak_deviation_bps FROM depeg_events ORDER BY id")).toEqual([{ id: 1, peak_deviation_bps: -200 }, { id: 2, peak_deviation_bps: -200 }]);
    expect(qAll(sqlite, "SELECT * FROM depeg_pending")).toEqual([]);
  });

  it("isolates a rolled-back duplicate repair", async () => {
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite);
    seedOpenEvent(sqlite, { id: 2, started_at: nowSec() - 7200 });
    sqlite.exec("CREATE TRIGGER stop BEFORE DELETE ON depeg_events BEGIN SELECT RAISE(ABORT,'dupe'); END");
    const run = () => detectDepegEvents(db, [usdt(0.9), usdc(0.9)]);
    await expect(run()).rejects.toThrow("dupe");
    expect(qAll(sqlite, "SELECT stablecoin_id FROM depeg_pending")).toEqual([{ stablecoin_id: "usdc-circle" }]);
    expect(qAll(sqlite, "SELECT peak_price FROM depeg_events")).toEqual([{ peak_price: 0.98 }, { peak_price: 0.98 }]);
    sqlite.exec("CREATE TRIGGER fail BEFORE INSERT ON depeg_pending BEGIN SELECT RAISE(ABORT,'main'); END");
    await expect(run()).rejects.toHaveProperty("failures.size", 2);
  });

  it("closes unrelated orphans before reporting failed writes", async () => {
    const { sqlite, db } = openDb();
    for (const id of [1, 2, 3]) seedOpenEvent(sqlite, { id, stablecoin_id: `removed-${id}` });
    sqlite.exec(`
      CREATE TRIGGER fail_main BEFORE UPDATE OF price_coverage_json ON depeg_events WHEN OLD.id=1 BEGIN SELECT RAISE(ABORT,'main'); END;
      CREATE TRIGGER fail_close BEFORE UPDATE OF ended_at ON depeg_events WHEN OLD.id=2 BEGIN SELECT RAISE(ABORT,'close'); END`);
    await expect(detectDepegEvents(db, [])).rejects.toHaveProperty("failures.size", 2);
    expect(qAll(sqlite, "SELECT ended_at FROM depeg_events ORDER BY id")).toEqual(
      [null, null, nowSec()].map(ended_at => ({ ended_at })));
  });

  it("skips new pending writes and emits a degraded warning when open-event hydration reaches its limit", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = mockD1([{ match: "depeg_events", rows: Array.from({ length: CAP }, (_, id) => openRow({ id, stablecoin_id: `open-${id}`, symbol: `OPEN${id}`, started_at: 1_700_000_000, recovery_first_seen_at: null })) }, { match: "dex_prices", rows: [] }]);
    const sqls = trackPrepare(db);
    await detectDepegEvents(db, [usdt(0.98)]);
    expect(sqls.some((s) => s.includes("INSERT INTO depeg_pending"))).toBe(false);
    expect(warnSpy.mock.calls.map(([m]) => String(m))).toContainEqual(expect.stringContaining('"event":"depeg_open_event_limit_reached"'));
  });

  it("continues orphan cleanup and emits a degraded warning when its open-event query reaches the limit", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = mockD1([{ match: "SELECT open_event.*", rows: [] }, { match: "UPDATE depeg_events SET ended_at", rows: [] }, { match: "SELECT id, stablecoin_id FROM depeg_events", rows: [] }, { match: "SELECT id, stablecoin_id, started_at FROM depeg_events", rows: Array.from({ length: CAP }, (_, id) => ({ id, stablecoin_id: `orphan-${id}`, started_at: 1_700_000_000 })) }, { match: "dex_prices", rows: [] }]);
    const sqls = trackPrepare(db);
    await detectDepegEvents(db, [usdt(1.001)]);
    expect(sqls.filter(isCloseEventUpdate)).toHaveLength(CAP);
    expect(warnSpy.mock.calls.map(([m]) => String(m))).toContainEqual(expect.stringContaining('"pass":"orphan-cleanup"'));
  });

  it("creates neither pending nor live rows for stable prices, NAV tokens, or invalid prices", async () => {
    const { sqlite, db } = openDb();
    await detectDepegEvents(db, [usdt(1.001), usdc(0.999), makeAsset({ id: "nav-token-test", symbol: "NAVT", price: 0.5 }), eurc(null), brz(NaN), a7a5(0)]);
    expect([qAll(sqlite, "SELECT * FROM depeg_pending"), qAll(sqlite, "SELECT * FROM depeg_events")]).toEqual([[], []]);
  });

  it("censuses every non-NAV eligible asset with the first failing gate and leaves event writes unchanged", async () => {
    const { sqlite, db } = openDb();
    const now = nowSec();
    seedOpenEvent(sqlite, { id: 7, stablecoin_id: "eurc-circle", symbol: "EUROC", peg_type: "peggedEUR", peg_reference: 1.08, source: "backfill" });
    const lifecycle = "SELECT id, ended_at, peak_deviation_bps, peak_price, recovery_price, close_reason FROM depeg_events ORDER BY id";
    const before = qAll(sqlite, lifecycle);
    const result = await detectDepegEvents(db, [
      usdt(1.001), usdt(null), usdc(null),
      makeAsset({ id: "susd-solayer", symbol: "sUSD", price: 1.1814, priceSource: "protocol-redeem", priceObservedAtMode: "upstream", circulating: { solana: 730_000 } }),
      eurc(1.08, { circulating: {} }), brz(0.1876, { circulating: { ethereum: 0 } }),
      makeAsset({ id: "nav-token-test", symbol: "NAVT", price: 0.5 }), makeAsset({ id: "untracked-coin", symbol: "UNT", price: 0.5 }),
    ]);
    expect(result).toEqual({
      status: "completed",
      census: {
        scope: "psi-non-nav-before-supply-floor", evaluatedAt: now, eligibleCount: 6, observedCount: 1, unavailableCount: 4, belowFloorCount: 1,
        reasonCounts: { "primary-unusable": 2, "supply-unavailable": 1, "asset-absent": 1 }, unavailableIdsTruncated: false,
        unavailableAssets: [
          { id: "usdc-circle", reason: "primary-unusable", reviewedNominalReference: false },
          { id: "susd-solayer", reason: "primary-unusable", reviewedNominalReference: false, observedNonParityProtocolRedeem: true },
          { id: "eurc-circle", reason: "supply-unavailable", reviewedNominalReference: false },
          { id: "a7a5-old-vector", reason: "asset-absent", reviewedNominalReference: false },
        ],
      },
    });
    expect(qAll(sqlite, lifecycle)).toEqual(before);
    expect(qAll(sqlite, "SELECT * FROM depeg_pending")).toEqual([]);
  });

  it.each([["missing clock", { priceObservedAt: undefined }], ["missing price", { price: null }]] as const)(
    "does not count duplicate Solayer redemption marks when the first quote has %s",
    async (_scenario, invalid) => {
      const mark = makeAsset({ id: "susd-solayer", symbol: "sUSD", price: 1.1814, priceSource: "protocol-redeem", priceObservedAtMode: "upstream" });
      const res = await detectDepegEvents(openDb().db, [{ ...mark, ...invalid } as ReturnType<typeof makeAsset>, mark]);
      expect(res.status === "completed" ? res.census.unavailableAssets?.filter((asset) => asset.reason === "primary-unusable") : null)
        .toEqual([{ id: "susd-solayer", reason: "primary-unusable", reviewedNominalReference: false }]);
    },
  );

  it("names reference and native-quote gaps in the census", async () => {
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite, { id: 8, stablecoin_id: "brz-transfero", symbol: "BRZ", peg_type: "peggedREAL", peg_reference: 1, start_price: 0.97, peak_price: 0.97, peak_deviation_bps: -300 });
    const gaps = await detectDepegEvents(db, [brz(0.1876), a7a5(0.02)], { peggedREAL: 0.18765951 });
    expect(gaps.status === "completed" ? gaps.census.reasonCounts : null).toEqual({ "native-quote-unavailable": 1, "non-authoritative-reference": 1, "asset-absent": 4 });
    const named = gaps.status === "completed" ? gaps.census.unavailableAssets ?? [] : [];
    expect(named.filter((asset) => asset.reason !== "asset-absent").map(({ id, reason }) => [id, reason]).sort())
      .toEqual([["a7a5-old-vector", "non-authoritative-reference"], ["brz-transfero", "native-quote-unavailable"]].sort());
    expect(named).toHaveLength(6);
  });

  it("returns an all-absent census for empty input", async () => {
    expect(await detectDepegEvents(openDb().db, [])).toMatchObject({
      status: "completed", census: { eligibleCount: 6, observedCount: 0, belowFloorCount: 0, unavailableCount: 6, reasonCounts: { "asset-absent": 6 } },
    });
  });

  it.each([true, false])("records reviewed nominal source facts (reviewed=%s)", async (reviewed) => {
    const ref = { price: 1, source: "protocol-par", mode: "nominal_reference" as const };
    const res = await detectDepegEvents(openDb().db, [{ ...usdc(1, { priceSource: "protocol-par" }), ...(reviewed ? { nominalPriceReference: ref } : {}) }]);
    expect(res.census?.unavailableAssets).toContainEqual({ id: "usdc-circle", reason: "primary-unusable", reviewedNominalReference: reviewed });
  });

  it("excludes an absent historical member from the census but still flags a missing active member", async () => {
    const active = () => [usdt(1), usdc(1), { ...makeAsset({ id: "susd-solayer", symbol: "sUSD", price: 1 }), parityQuoteUnit: "accrued-token" as const }, eurc(1.08), brz(0.18765951), a7a5(0.02)];
    const censusOf = async (assets: ReturnType<typeof makeAsset>[]) => {
      const r = await detectDepegEvents(openDb().db, assets);
      if (r.status !== "completed") throw new Error("Expected completed");
      return r.census;
    };
    const complete = await censusOf(active());
    expect([complete.eligibleCount, complete.reasonCounts["asset-absent"]]).toEqual([6, undefined]);
    const withHist = await censusOf([...active(), makeAsset({ id: "iron-historical", symbol: "IRON", price: 1 })]);
    expect([withHist.eligibleCount, withHist.observedCount]).toEqual([7, complete.observedCount + 1]);
    const missing = await censusOf(active().slice(1));
    expect([missing.eligibleCount, missing.reasonCounts["asset-absent"], missing.unavailableCount]).toEqual([6, 1, complete.unavailableCount + 1]);
  });

  it.each([
    ["usdt-tether", "USDT", "peggedUSD", 1, 99, false], ["usdt-tether", "USDT", "peggedUSD", 1, 100, true],
    ["eurc-circle", "EUROC", "peggedEUR", 1.08, 149, false], ["eurc-circle", "EUROC", "peggedEUR", 1.08, 150, true],
  ] as const)("routes %s at %i reference and %i bps to pending=%s", async (id, symbol, pegType, reference, bps, pending) => {
    const { sqlite, db } = openDb();
    const now = nowSec();
    const fx = referenceState({ peggedEUR: 1.08 }, now - 60);
    await persistFxRateState(db, fx.rates, fx, now - 60);
    await detectDepegEvents(db, [makeAsset({ id, symbol, pegType, price: reference * (1 - bps / 10000), priceObservedAtMode: "upstream", priceObservedAt: now - 30 })], { peggedEUR: 1.08 });
    expect(qAll(sqlite, "SELECT stablecoin_id, direction, ROUND(first_seen_bps) AS first_seen_bps FROM depeg_pending"))
      .toEqual(pending ? [{ stablecoin_id: id, direction: "below", first_seen_bps: -bps }] : []);
    expect(qAll(sqlite, "SELECT * FROM depeg_events")).toEqual([]);
  });

  it("persists a worsening peak without replacing the event's origin", async () => {
    const now = nowSec();
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite, { started_at: now - 600 });
    await detectDepegEvents(db, [usdt(0.96)]);
    expect(qAll(sqlite, "SELECT id, started_at, start_price, peak_deviation_bps, peak_price, ended_at FROM depeg_events"))
      .toEqual([{ id: 1, started_at: now - 600, start_price: 0.98, peak_deviation_bps: -400, peak_price: 0.96, ended_at: null }]);
  });

  function seedHead(sqlite: ReturnType<typeof openDb>["sqlite"], now: number, hasRows = 0) {
    sqlite.exec(`INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed)
        VALUES (1, 'liq', ${now}, ${now}, 1);
      INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES ('usdt-tether', 1, ${hasRows});`);
  }

  it.each([true, false])("requires a readable head for sustained recovery (published=%s)", async (published) => {
    const now = nowSec();
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite, { recovery_first_seen_at: now - 900, recovery_last_seen_at: now - 900 });
    if (published) seedHead(sqlite, now);
    await detectDepegEvents(db, [usdt(1.001)]);
    expect(qAll(sqlite, "SELECT id, ended_at, recovery_price, recovery_first_seen_at FROM depeg_events"))
      .toEqual([{ id: 1, ended_at: published ? now : null, recovery_price: published ? 1.001 : null, recovery_first_seen_at: published ? now - 900 : null }]);
  });

  it("keeps the recovery veto from qualifying published pools", async () => {
    const now = nowSec();
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite, { recovery_first_seen_at: now - 900, recovery_last_seen_at: now - 900 });
    seedHead(sqlite, now, 1);
    sqlite.exec(`INSERT INTO dex_price_challenger_payloads_v2 (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd, price_observed_at)
        VALUES (1, 'usdt-tether', 'pool', 'ethereum', 'curve', 'curve', 0.92, 2000000, ${now - 60}),
               (1, 'usdt-tether', 'pool2', 'ethereum', 'balancer', 'balancer', 0.92, 2000000, ${now - 60});`);
    await detectDepegEvents(db, [usdt(1)]);
    expect(sqlite.prepare("SELECT ended_at, recovery_first_seen_at FROM depeg_events").get()).toEqual({ ended_at: null, recovery_first_seen_at: null });
  });

  it("closes the old direction and persists the opposite pending candidate", async () => {
    const now = nowSec();
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite);
    await detectDepegEvents(db, [usdt(1.02)]);
    expect(qAll(sqlite, "SELECT id, direction, ended_at, recovery_price, close_reason FROM depeg_events"))
      .toEqual([{ id: 1, direction: "below", ended_at: now, recovery_price: null, close_reason: "superseded-direction" }]);
    expect(qAll(sqlite, "SELECT stablecoin_id, direction, first_price FROM depeg_pending"))
      .toEqual([{ stablecoin_id: "usdt-tether", direction: "above", first_price: 1.02 }]);
  });

  it("merges duplicates into the earliest event and absorbs the worst peak", async () => {
    const now = nowSec();
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite, { id: 2, started_at: now - 3600, peak_deviation_bps: -300, peak_price: 0.97 });
    seedOpenEvent(sqlite, { id: 7, started_at: now - 7200, start_price: 0.985, peak_deviation_bps: -150, peak_price: 0.985 });
    await detectDepegEvents(db, [usdt(0.98)]);
    expect(qAll(sqlite, "SELECT id, started_at, start_price, peak_deviation_bps, peak_price, ended_at FROM depeg_events"))
      .toEqual([{ id: 7, started_at: now - 7200, start_price: 0.985, peak_deviation_bps: -300, peak_price: 0.97, ended_at: null }]);
  });

  it.each([[{}, false], [{ ethereum: 0 }, true]] as const)("evaluates supply-loss closure for supply %j (closed=%s)", async (circulating, closed) => {
    const now = nowSec();
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite);
    await detectDepegEvents(db, [usdt(0.9, { circulating })]);
    expect(qAll(sqlite, "SELECT id, ended_at, recovery_price, close_reason FROM depeg_events"))
      .toEqual([closed ? { id: 1, ended_at: now, recovery_price: null, close_reason: "coverage-lost-supply" } : { id: 1, ended_at: null, recovery_price: null, close_reason: null }]);
  });

  it.each([[5, "above"], [0.01, "below"]] as const)("routes extreme price %s into %s pending confirmation", async (price, direction) => {
    const { sqlite, db } = openDb();
    await detectDepegEvents(db, [usdt(price)]);
    expect(qAll(sqlite, "SELECT stablecoin_id, direction, first_price FROM depeg_pending")).toEqual([{ stablecoin_id: "usdt-tether", direction, first_price: price }]);
    expect(qAll(sqlite, "SELECT * FROM depeg_events")).toEqual([]);
  });

  it("persists ambiguous recovery corroborated by independent DEX protocols", async () => {
    const now = nowSec();
    const { sqlite, db } = openDb();
    seedOpenEvent(sqlite, { recovery_first_seen_at: now - 960, recovery_last_seen_at: now - 960, recovery_evidence_source: "dex" });
    seedHead(sqlite, now);
    seedDexEvidence(sqlite, 0.9998, [{ protocol: "fluid", price: 0.9997, tvl: 900_000 }, { protocol: "balancer", price: 1.0001, tvl: 700_000 }, { protocol: "curve", price: 0.9999, tvl: 300_000 }]);
    await detectDepegEvents(db, [usdt(0.9999, { priceSource: "cached", priceConfidence: "fallback", priceUpdatedAt: now - 600 })]);
    expect(qAll(sqlite, "SELECT id, ended_at, recovery_price, close_reason FROM depeg_events")).toEqual([{ id: 1, ended_at: now, recovery_price: 0.9998, close_reason: "recovered-dex" }]);
  });

  const runMock = async (rows: Record<string, unknown>[], dex: Record<string, unknown>[], assets: ReturnType<typeof makeAsset>[], fx?: Record<string, number>) => {
    const db = mockD1([{ match: "depeg_events", rows }, { match: "dex_prices", rows: dex },
      { match: "FROM dex_price_challenger_heads_v2", rows: rows.map(({ stablecoin_id }) =>
        ({ stablecoin_id, has_rows: 0, source_coverage_complete: 1, snapshot_at: nowSec(), published_at: nowSec() })) }]);
    const sqls = trackPrepare(db);
    await detectDepegEvents(db, assets, fx);
    return { db, sqls };
  };
  const hasSql = (sqls: string[], sub: string) => sqls.some((s) => s.includes(sub));

  it("closes a stale live event when fresh multi-source primary agreement is back inside threshold", async () => {
    const now = nowSec();
    const result = await runMock([openRow({ recovery_first_seen_at: now - 900, recovery_last_seen_at: now - 900 })], [], [usdt(0.9992, { priceSource: "coingecko+defillama-list", priceConfidence: "high", priceObservedAtMode: "unknown", agreeSources: ["coingecko", "defillama-list"] })]);
    expect(hasSql(result.sqls, "UPDATE depeg_events SET ended_at")).toBe(true);
  });

  it("keeps a live event open through an opposite low-confidence tick without DEX support", async () => {
    const above = [openRow({ direction: "above", peak_deviation_bps: 220, start_price: 1.022, peak_price: 1.022 })];
    const result = await runMock(above, [], [usdt(0.55, { priceSource: "coingecko", priceConfidence: "low" })]);
    expect(["UPDATE depeg_events SET ended_at", "INSERT INTO depeg_pending", "INSERT INTO depeg_events"].some((q) => hasSql(result.sqls, q))).toBe(false);
  });

  it("retires a stale live event when an opposite low-confidence move has same-direction DEX support", async () => {
    const above = [openRow({ direction: "above", peak_deviation_bps: 220, start_price: 1.022, peak_price: 1.022 })];
    const result = await runMock(above, [dexRow(0.55, [{ protocol: "curve", price: 0.55, tvl: 3e6 }, { protocol: "uniswap", price: 0.551, tvl: 2e6 }])], [usdt(0.55, { priceSource: "coingecko", priceConfidence: "low" })]);
    expect(["UPDATE depeg_events SET ended_at", "INSERT INTO depeg_pending", "INSERT INTO depeg_events"].map((q) => hasSql(result.sqls, q))).toEqual([true, true, false]);
  });

  it("skips coins with supply below $1M", async () => {
    const { sqls } = await runMock([], [], [usdc(0.9, { circulating: { ethereum: 500_000 } })]);
    expect(hasSql(sqls, "INSERT INTO depeg_events") || hasSql(sqls, "INSERT INTO depeg_pending")).toBe(false);
  });

  it("fails closed without a live or cached RUB reference and writes no A7A5 depeg", async () => {
    const { sqls } = await runMock([], [], [a7a5(0.02)]);
    expect(hasSql(sqls, "INSERT INTO depeg_events") || hasSql(sqls, "INSERT INTO depeg_pending")).toBe(false);
  });

  it("does not suppress a new event when fresh DEX data is below the depeg trust TVL floor", async () => {
    const now = nowSec();
    expect(hasSql((await runMock([], [{ stablecoin_id: "usdt-tether", dex_price_usd: 1.0005, deviation_from_primary_bps: 5, source_pool_count: 1, source_total_tvl: 250_000, updated_at: now - 60 }], [usdt(0.98)])).sqls, "INSERT INTO depeg_pending")).toBe(true);
  });

  it("does not open a live event from cached fallback prices", async () => {
    const now = nowSec();
    const rCached = await runMock([], [], [usdt(0.98, { priceSource: "cached", priceConfidence: "fallback", priceUpdatedAt: now - 600 })]);
    expect([hasSql(rCached.sqls, "INSERT INTO depeg_events"), hasSql(rCached.sqls, "INSERT INTO depeg_pending")]).toEqual([false, false]);
  });

  it("starts a native recovery from a fresh BRL quote without counting legacy detector timestamps", async () => {
    const now = nowSec();
    vi.mocked(fetchCurrentNativePegQuotes).mockResolvedValueOnce(new Map([["brz-transfero", { stablecoinId: "brz-transfero", geckoId: "brz", pegCurrency: "BRL", price: 0.995, updatedAt: now - 60, derivation: tradedPair }]]));
    const rBrl = await runMock([openRow({ stablecoin_id: "brz-transfero", symbol: "BRZ", peg_type: "peggedREAL", direction: "above", peak_deviation_bps: 180, start_price: 0.1909, peak_price: 0.191, recovery_first_seen_at: now - 900, recovery_last_seen_at: now - 900 })], [], [brz(0.190587)], { peggedREAL: 0.18765951 });
    expect([rBrl.sqls.some(isCloseEventUpdate), hasSql(rBrl.sqls, "SET recovery_first_seen_at = COALESCE")]).toEqual([false, true]);
  });

  it("updates peak for confirmed extreme moves below 50% of peg on an ongoing event", async () => {
    const now = nowSec();
    expect(hasSql((await runMock([openRow({ peak_deviation_bps: -4000, start_price: 0.6, peak_price: 0.6 })], [{ stablecoin_id: "usdt-tether", dex_price_usd: 0.3, deviation_from_primary_bps: 0, source_pool_count: 4, source_total_tvl: 5e6, updated_at: now - 60 }], [usdt(0.3)])).sqls, "UPDATE depeg_events SET peak_deviation_bps")).toBe(true);
  });

  it("updates a worse same-direction peak when low-confidence primary is corroborated by DEX at the secondary bar", async () => {
    const rLowPeak = await runMock([openRow({ peak_deviation_bps: -200, start_price: 0.98, peak_price: 0.98 })],
      [dexRow(0.985, [{ protocol: "curve", price: 0.985, tvl: 2e6 }, { protocol: "uniswap", price: 0.9845, tvl: 2e6 }], { deviation_from_primary_bps: 240, source_pool_count: 4, source_total_tvl: 4e6 })],
      [usdt(0.97, { priceSource: "coingecko", priceConfidence: "low" })]);
    expect(rLowPeak.db.getHistory().find((e) => e.sql.startsWith("UPDATE depeg_events SET peak_deviation_bps = ?, peak_price = ?"))?.binds).toEqual([-300, 0.97, 1, "usd", null, null, 1]);
  });

  const oneNearPegDex = () => dexRow(0.9993, [
    { protocol: "bunni-ethereum", price: 0.9993, tvl: 1_451_774 },
    { protocol: "uniswap-v4-ethereum", price: 0.31388474, tvl: 627_528 },
    { protocol: "curve", price: 0.111775, tvl: 64_711 },
  ], { deviation_from_primary_bps: 5, source_pool_count: 6, source_total_tvl: 2_143_513 });

  it("keeps an ongoing event open when ambiguous recovery has only one near-peg DEX protocol", async () => {
    const now = nowSec();
    const { sqls } = await runMock(
      [openRow({ peak_deviation_bps: -8800, started_at: now - 7200, start_price: 0.12, peak_price: 0.11 })],
      [oneNearPegDex()],
      [usdt(1.0001, { priceSource: "cached", priceConfidence: "fallback", priceUpdatedAt: now - 600 })],
    );
    expect(hasSql(sqls, "UPDATE depeg_events SET ended_at")).toBe(false);
  });

  it("does not suppress a new event when aggregate DEX recovery lacks corroborating protocol support", async () => {
    const { sqls } = await runMock([], [oneNearPegDex()], [usdt(0.98)]);
    expect(hasSql(sqls, "INSERT INTO depeg_pending")).toBe(true);
  });

  it("keeps an ongoing event open when authoritative primary recovery conflicts with trusted DEX depeg evidence", async () => {
    const now = nowSec();
    const contraDex = dexRow(0.9439, [{ protocol: "curve", price: 0.9438, tvl: 11e6 }, { protocol: "pancakeswap", chain: "bsc", price: 0.9461, tvl: 5e6 }, { protocol: "uniswap-v4", price: 0.9442, tvl: 3e6 }], { deviation_from_primary_bps: -566, source_pool_count: 6, source_total_tvl: 19_900_000 });
    expect(hasSql((await runMock([openRow({ peak_deviation_bps: -1059, started_at: now - 10 * 86400, start_price: 0.989, peak_price: 0.894 })], [contraDex], [usdt(1.0006, { priceSource: "coingecko", priceConfidence: "high", priceUpdatedAt: now - 60 })])).sqls, "UPDATE depeg_events SET ended_at")).toBe(false);
  });

  it("does not orphan-close tracked events during transient invalid-price data gaps", async () => {
    const now = nowSec();
    expect((await runMock([openRow({ peak_deviation_bps: -240, started_at: now - 7200 })], [], [usdt(Number.NaN, { priceSource: "defillama", circulating: { ethereum: 10e6 } })])).sqls.filter(isCloseEventUpdate)).toHaveLength(0);
  });

  it("does not orphan-close tracked events when a partial payload omits the coin entirely", async () => {
    const now = nowSec();
    expect((await runMock([openRow({ peak_deviation_bps: -240, started_at: now - 7200 })], [], [usdc(1)])).db.getHistory().filter((e) => isCloseEventUpdate(e.sql))).toHaveLength(0);
  });

  it("still orphan-closes open events for coins removed from the tracked universe", async () => {
    const now = nowSec();
    const rOrphan = await runMock([openRow({ id: 99, stablecoin_id: "removed-coin", symbol: "OLD", peak_deviation_bps: -240, started_at: now - 7200 })], [], [usdc(1)]);
    expect(rOrphan.db.getHistory().find((e) => isCloseEventUpdate(e.sql))?.binds).toEqual([now, null, "orphan-tracking-removed", null, null, null, null, null, 99]);
  });

  describe("long-running (>30d) re-escalation", () => {
    const D = 86_400;
    const readEsc = (s: ReturnType<typeof openDb>["sqlite"], id = 1) =>
      s.prepare("SELECT peak_deviation_bps, peak_escalated_at, peak_escalation_anchor_bps, peak_escalation_candidate_at, peak_escalation_candidate_seen_at FROM depeg_events WHERE id = ?").get(id);
    const esc = (bps: number, escAt: number | null, anchor: number | null, cand: number | null = null, seen: number | null = cand) =>
      ({ peak_deviation_bps: bps, peak_escalated_at: escAt, peak_escalation_anchor_bps: anchor, peak_escalation_candidate_at: cand, peak_escalation_candidate_seen_at: seen });
    const auth = (t: number, price: number, ov: Partial<Parameters<typeof makeAsset>[0]> = {}) =>
      usdt(price, { priceUpdatedAt: t - 30, priceObservedAt: t - 30, priceObservedAtMode: "upstream", ...ov });
    const runAt = async (db: D1Database, t: number, assets: ReturnType<typeof makeAsset>[], fx?: Record<string, number>) => {
      vi.setSystemTime(t * 1000);
      await detectDepegEvents(db, assets, fx);
    };

    it("never arms re-escalation through Day 30", async () => {
      const { sqlite, db } = openDb();
      const t0 = nowSec();
      seedOpenEvent(sqlite, { started_at: t0 - 28 * D, peak_deviation_bps: -300, peak_price: 0.97 });
      await runAt(db, t0, [auth(t0, 0.8)]);
      await runAt(db, t0 + 1_200, [auth(t0 + 1_200, 0.8)]);
      expect(readEsc(sqlite)).toEqual(esc(-2_000, null, null));
      await runAt(db, t0 + 2 * D, [auth(t0 + 2 * D, 0.75)]);
      expect(readEsc(sqlite)).toEqual(esc(-2_500, null, null));
    });

    it("seeds a Day-30+ anchor and confirms consecutive qualifying ticks spanning at least 15 minutes", async () => {
      const t0 = nowSec();
      const { sqlite, db } = openDb();
      seedOpenEvent(sqlite, { started_at: t0 - 31 * D, peak_deviation_bps: -1_500, peak_price: 0.85 });
      await runAt(db, t0, [auth(t0, 0.96)]);
      expect(readEsc(sqlite)).toEqual(esc(-1_500, null, 400));
      const d1 = t0 + 900;
      await runAt(db, d1, [auth(d1, 0.935)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_candidate_at: d1 - 30, peak_escalation_candidate_seen_at: d1 - 30 });
      await runAt(db, d1 + 600, [auth(d1 + 600, 0.934)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_candidate_at: d1 - 30, peak_escalation_candidate_seen_at: d1 + 570 });
      const d3 = d1 + 1_200;
      await runAt(db, d3, [auth(d3, 0.934, { priceObservedAt: d1 + 570, priceUpdatedAt: d1 + 570 })]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_candidate_at: d1 - 30, peak_escalation_candidate_seen_at: d1 + 570 });
      await runAt(db, d3, [auth(d3, 0.934)]);
      expect(readEsc(sqlite)).toEqual(esc(-1_500, d3 - 30, 660));
    });

    it("requires a new qualifying run after interruptions and coverage gaps", async () => {
      const { sqlite, db } = openDb();
      const t0 = nowSec();
      seedOpenEvent(sqlite, { started_at: t0 - 35 * D, peak_deviation_bps: -400, peak_escalation_anchor_bps: 400 });
      await runAt(db, t0, [auth(t0, 0.93)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalation_candidate_at: t0 - 30 });
      await runAt(db, t0 + 900, [auth(t0 + 900, 0.958)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_anchor_bps: 400, peak_escalation_candidate_at: null });
      await runAt(db, t0 + 1_800, [auth(t0 + 1_800, 0.93)]);
      await runAt(db, t0 + 2_700, [auth(t0 + 2_700, 0.9925)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_anchor_bps: 400, peak_escalation_candidate_at: null });
      await runAt(db, t0 + 3_600, [auth(t0 + 3_600, 0.93)]);
      await runAt(db, t0 + 4_050, [auth(t0 + 4_050, 0.93, { priceSource: "coingecko", priceConfidence: "low" })]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_candidate_at: null });
      await runAt(db, t0 + 4_500, [auth(t0 + 4_500, 0.93)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_candidate_at: t0 + 4_470 });
      await runAt(db, t0 + 5_100, []);
      await runAt(db, t0 + 5_700, [auth(t0 + 5_700, 0.93)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_candidate_at: t0 + 5_670 });
      await runAt(db, t0 + 9_300, [auth(t0 + 9_300, 0.93)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_candidate_at: t0 + 9_270 });
    });

    it("accumulates slow creep against the initial re-escalation anchor", async () => {
      const t0 = nowSec();
      const { sqlite, db } = openDb();
      seedOpenEvent(sqlite, { started_at: t0 - 31 * D, peak_deviation_bps: -400, peak_price: 0.96 });
      await runAt(db, t0, [auth(t0, 0.96)]);
      for (const [d, p] of [[1, 0.95], [2, 0.94]] as const) {
        await runAt(db, t0 + d * D, [auth(t0 + d * D, p)]);
        expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_anchor_bps: 400, peak_escalation_candidate_at: null });
      }
      const d34 = t0 + 3 * D;
      await runAt(db, d34, [auth(d34, 0.935)]);
      await runAt(db, d34 + 900, [auth(d34 + 900, 0.934)]);
      expect(readEsc(sqlite)).toEqual(esc(-660, d34 + 870, 660));
    });

    it("caps the required re-escalation move at 1500 bps", async () => {
      const t0 = nowSec();
      const { sqlite, db } = openDb();
      seedOpenEvent(sqlite, { started_at: t0 - 45 * D, peak_deviation_bps: -8_000, peak_price: 0.2, peak_escalation_anchor_bps: 8_000 });
      await runAt(db, t0, [auth(t0, 0.06)]);
      expect(readEsc(sqlite)).toMatchObject({ peak_escalated_at: null, peak_escalation_anchor_bps: 8_000, peak_escalation_candidate_at: null });
      await runAt(db, t0 + 900, [auth(t0 + 900, 0.05)]);
      await runAt(db, t0 + 1_800, [auth(t0 + 1_800, 0.05)]);
      expect(readEsc(sqlite)).toEqual(esc(-9_500, t0 + 1_770, 9_500));
    });

    it("does not escalate from confirmation-required or DEX-supported ticks", async () => {
      const t0 = nowSec();
      const { sqlite, db } = openDb();
      seedOpenEvent(sqlite, { started_at: t0 - 35 * D, peak_deviation_bps: -300, peak_price: 0.97 });
      seedDexEvidence(sqlite, 0.9, [{ protocol: "curve", price: 0.9, tvl: 3e6 }, { protocol: "uniswap", price: 0.9, tvl: 2e6 }]);
      await runAt(db, t0, [auth(t0, 0.9, { priceSource: "coingecko", priceConfidence: "low" })]);
      expect(readEsc(sqlite)).toEqual(esc(-1_000, null, null));
      sqlite.exec("UPDATE depeg_events SET peak_escalation_anchor_bps = 300 WHERE id = 1; DELETE FROM dex_prices;");
      vi.setSystemTime((t0 + 900) * 1000);
      seedDexEvidence(sqlite, 0.85, [{ protocol: "curve", price: 0.85, tvl: 3e6 }, { protocol: "uniswap", price: 0.85, tvl: 2e6 }]);
      await detectDepegEvents(db, [auth(t0 + 900, 0.85, { priceSource: "coingecko", priceConfidence: "single-source" })]);
      expect(readEsc(sqlite)).toEqual(esc(-1_500, null, 300));
    });

    it("carries escalation through a duplicate merge and a reopen within six hours", async () => {
      const t0 = nowSec();
      const { sqlite, db } = openDb();
      const escAt = t0 - 3 * D;
      seedOpenEvent(sqlite, { id: 1, started_at: t0 - 40 * D, peak_deviation_bps: -250, peak_price: 0.975, peak_escalation_anchor_bps: 300, peak_escalated_at: null });
      seedOpenEvent(sqlite, { id: 2, started_at: t0 - 39 * D, peak_deviation_bps: -900, peak_price: 0.91, peak_escalation_anchor_bps: 600, peak_escalated_at: escAt });
      seedOpenEvent(sqlite, { id: 10, stablecoin_id: "usdc-circle", symbol: "USDC", started_at: t0 - 40 * D, ended_at: t0 - 3_600, peak_deviation_bps: -500, peak_price: 0.95, peak_escalation_anchor_bps: 500, peak_escalated_at: escAt });
      const prevKey = `ddr2:${"a".repeat(32)}`;
      sqlite.prepare("INSERT INTO depeg_resolver_incident_event_links (incident_key, event_id, relation, linked_at) VALUES (?, 10, 'observed', ?)").run(prevKey, t0 - 40 * D);
      sqlite.prepare("INSERT INTO depeg_resolver_incidents (incident_key, stablecoin_id, peg_currency, direction, first_event_id, current_event_id, first_started_at, current_started_at, first_observed_peak_bucket_bps, source_fingerprint, created_at, updated_at) VALUES (?, 'usdc-circle', 'USD', 'below', 10, 10, ?, ?, 500, ?, ?, ?)").run(prevKey, t0 - 40 * D, t0 - 40 * D, "b".repeat(64), t0 - 40 * D, t0 - 40 * D);
      seedOpenEvent(sqlite, { id: 11, stablecoin_id: "usdc-circle", symbol: "USDC", started_at: t0 - 1_800, ended_at: null, peak_deviation_bps: -250, peak_price: 0.975 });
      await runAt(db, t0, [auth(t0, 0.955), auth(t0, 0.975, { id: "usdc-circle", symbol: "USDC" })]);
      expect(readEsc(sqlite, 1)).toEqual(esc(-900, escAt, 600));
      expect(readEsc(sqlite, 11)).toEqual(esc(-250, escAt, 500));
    });

    it("escalates native-domain events using traded quotes", async () => {
      const t0 = nowSec();
      const { sqlite, db } = openDb();
      seedOpenEvent(sqlite, { id: 20, stablecoin_id: "brz-transfero", symbol: "BRZ", peg_type: "peggedREAL", started_at: t0 - 35 * D, start_price: 0.98, peak_price: 0.98, peak_deviation_bps: -200, peg_reference: 1, pending_reason: "confirmation-window+native-origin" });
      for (const [offset, nPrice] of [[0, 0.98], [900, 0.95], [1_800, 0.95]] as const) {
        const ts = t0 + offset;
        vi.setSystemTime(ts * 1000);
        const fx = referenceState({ peggedREAL: 0.19 }, ts - 60);
        await persistFxRateState(db, fx.rates, fx, ts - 60);
        vi.mocked(fetchCurrentNativePegQuotes).mockResolvedValueOnce(new Map([["brz-transfero", { stablecoinId: "brz-transfero", geckoId: "brz", pegCurrency: "BRL", price: nPrice, updatedAt: ts - 30, derivation: tradedPair }]]));
        await detectDepegEvents(db, [auth(ts, 0.18, { id: "brz-transfero", symbol: "BRZ", pegType: "peggedREAL" })], { peggedREAL: 0.19 });
      }
      expect(readEsc(sqlite, 20)).toEqual(esc(-500, t0 + 1_770, 500));
    });
  });
});
