import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { handleDigestSnapshot } from "../digest-snapshot";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { DigestSnapshotResponseSchema } from "@shared/types/digest";
import { API_CACHE_PROFILES } from "@shared/lib/api-cache-profiles";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  fixtures.closeAll();
  vi.useRealTimers();
});

const nowSec = Math.floor(Date.now() / 1000);
const todayStr = new Date(nowSec * 1000).toISOString().slice(0, 10);

const dayStart = Math.floor(new Date(`${todayStr}T00:00:00Z`).getTime() / 1000);

const snapshot = (db: D1Database, date: string) => handleDigestSnapshot(db, new URL(`https://x/api/digest-snapshot?date=${date}`));
const parsedSnapshot = async (db: D1Database, date: string) =>
  DigestSnapshotResponseSchema.parse(await (await snapshot(db, date)).json());
const digestInsert = (sqlite: ReturnType<typeof fixtures.open>["sqlite"]) =>
  sqlite.prepare("INSERT INTO daily_digest (generated_at, digest_text, input_data) VALUES (?, '', ?)");
const blacklistInsert = (sqlite: ReturnType<typeof fixtures.open>["sqlite"]) =>
  sqlite.prepare(`INSERT INTO blacklist_events
    (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
     timestamp, amount_usd_at_event, amount_status, explorer_tx_url, explorer_address_url, suppression_reason)
    VALUES (?, 'USDC', 'ethereum', 'Ethereum', 'blacklist', ?, ?, ?, ?, ?, 'resolved', '', '', ?)`);

function emptyEventMatches() {
  return [
    { match: "depeg_events", rows: [] },
    { match: "digest-snapshot:blacklist-summary", rows: [{ total_events: 0, valued_events: 0, known_amount_usd: null }] },
    { match: "blacklist_events", rows: [] },
  ];
}

function seedOctoberDigest(input: Record<string, unknown> = { totalMcapUsd: 100e9 }) {
  const day = Date.parse("2026-10-01T00:00:00Z") / 1000;
  const { sqlite, db } = fixtures.open();
  digestInsert(sqlite).run(day + 3600, JSON.stringify(input));
  return { sqlite, db, day };
}

describe("handleDigestSnapshot", () => {
  it("returns 400 for missing or invalid date and 404 when no digest exists", async () => {
    expect((await handleDigestSnapshot(mockD1(), new URL("https://x/api/digest-snapshot"))).status).toBe(400);
    expect((await snapshot(mockD1(), "not-a-date")).status).toBe(400);
    expect((await snapshot(mockD1([{ match: "daily_digest", rows: [] }]), todayStr)).status).toBe(404);
  });

  it("returns 200 with snapshot data and extracts weekly first/last daily endpoints", async () => {
    const db = mockD1([{ match: "daily_digest", rows: [{ generated_at: dayStart + 3600, input_data: JSON.stringify({ totalMcapUsd: 100e9, mcap7dDelta: 5 }) }] }, ...emptyEventMatches()]);
    const body = await readJsonResponse<Record<string, unknown>>(await snapshot(db, todayStr), 200);
    expect(body).toMatchObject({ date: todayStr, inputData: { totalMcapUsd: 100e9 }, depegEvents: [], blacklistEvents: [] });

    const weeklyDb = mockD1([{ match: "daily_digest", rows: [{ generated_at: dayStart + 3600, input_data: JSON.stringify({
      weekStartDate: "2026-03-10", weekEndDate: "2026-03-16",
      dailyDigests: [
        { date: "2026-03-10", inputData: { totalMcapUsd: 90e9, mcap7dDelta: 1 } },
        { date: "2026-03-14", inputData: { totalMcapUsd: 95e9, mcap7dDelta: 3 } },
        { date: "2026-03-16", inputData: { totalMcapUsd: 100e9, mcap7dDelta: 5 } },
      ],
    }) }] }, ...emptyEventMatches()]);
    const weekly = await readJsonResponse<{ inputData: { totalMcapUsd: number; mcap7dDelta: number }; prevInputData: { totalMcapUsd: number } }>(await snapshot(weeklyDb, todayStr), 200);
    expect(weekly.inputData).toMatchObject({ totalMcapUsd: 100e9, mcap7dDelta: 5 });
    expect(weekly.prevInputData.totalMcapUsd).toBe(90e9);
  });

  it("passes stored null seven-day change unchanged for daily and weekly reads", async () => {
    const rows = emptyEventMatches();
    const dailyDb = mockD1([{ match: "daily_digest", rows: [{ generated_at: dayStart + 3600, input_data: JSON.stringify({ totalMcapUsd: 100e9, mcap7dDelta: null }) }] }, ...rows]);
    expect((await readJsonResponse<{ inputData: { mcap7dDelta: null } }>(await snapshot(dailyDb, todayStr), 200)).inputData.mcap7dDelta).toBeNull();
    const weeklyDb = mockD1([{ match: "daily_digest", rows: [{ generated_at: dayStart + 3600, input_data: JSON.stringify({
      dailyDigests: [{ date: "2026-03-10", inputData: { totalMcapUsd: 90e9, mcap7dDelta: null } }, { date: "2026-03-16", inputData: { totalMcapUsd: 100e9, mcap7dDelta: null } }],
    }) }] }, ...rows]);
    const weekly = await readJsonResponse<{ inputData: { mcap7dDelta: null }; prevInputData: { mcap7dDelta: null } }>(await snapshot(weeklyDb, todayStr), 200);
    expect([weekly.inputData.mcap7dDelta, weekly.prevInputData.mcap7dDelta]).toEqual([null, null]);
  });

  it("uses the requested digest type when daily and weekly rows share a date and rejects malformed blobs", async () => {
    const dailyRow = { generated_at: dayStart + 3600, input_data: JSON.stringify({ totalMcapUsd: 100e9, mcap7dDelta: 1 }) };
    const weeklyRow = { generated_at: dayStart + 7200, input_data: JSON.stringify({ dailyDigests: [{ inputData: { totalMcapUsd: 90e9 } }, { inputData: { totalMcapUsd: 110e9 } }] }) };
    const db = mockD1([
      { match: "json_extract(digest_meta, '$.type') END = 'weekly'", rows: [], first: weeklyRow },
      { match: "digest_meta IS NULL OR CASE WHEN json_valid", rows: [], first: dailyRow },
      ...emptyEventMatches(),
    ]);
    expect((await readJsonResponse<{ inputData: { totalMcapUsd: number } }>(await snapshot(db, todayStr), 200)).inputData.totalMcapUsd).toBe(100e9);
    expect((await readJsonResponse<{ inputData: { totalMcapUsd: number } }>(await snapshot(db, `${todayStr}-weekly`), 200)).inputData.totalMcapUsd).toBe(110e9);

    const badDb = mockD1([{ match: "daily_digest", rows: [{ generated_at: dayStart + 3600, input_data: JSON.stringify({ legacyShape: true, mcap7dDelta: 5 }) }] }, ...emptyEventMatches()]);
    expect((await readJsonResponse<{ inputData: unknown }>(await snapshot(badDb, todayStr), 200)).inputData).toBeNull();
  });

  it.each([
    [0, { complete: false, observedCount: 0, unavailableCount: 2 }],
    [100e9, { complete: false, observedCount: 1, unavailableCount: 1 }],
    [100e9, undefined],
  ])("preserves optional captured supply coverage without upgrading legacy proof", async (totalMcapUsd, supplyCoverage) => {
    const { db } = seedOctoberDigest({ totalMcapUsd, supplyCoverage });
    const body = await parsedSnapshot(db, "2026-10-01");
    expect(body.inputData?.totalMcapUsd).toBe(totalMcapUsd);
    expect(body.inputData?.supplyCoverage).toEqual(supplyCoverage);
    expect(body.comparison).toBeNull();
  });

  it.each([
    { complete: true, observedCount: 2, unavailableCount: 1 },
    { complete: false, observedCount: -1, unavailableCount: 2 },
    { complete: true, observedCount: 2, unavailableCount: 0, memberFingerprint: "not-a-hash" },
  ])("withholds malformed supply proof at the snapshot boundary", async (supplyCoverage) => {
    const { db } = seedOctoberDigest({ totalMcapUsd: 100e9, supplyCoverage });
    const body = await parsedSnapshot(db, "2026-10-01");
    expect(body.inputData).toBeNull();
    expect(body.comparison).toBeNull();
  });

  it.each(["matched", "changed", "universe-changed", "partial", "legacy", "counts-only"])(
    "returns the actual skipped-day endpoint and requires cohort proof (%s)",
    async (kind) => {
      const { sqlite, db } = fixtures.open();
      const day = Date.parse("2026-10-01T00:00:00Z") / 1000;
      const coverage = { complete: true, observedCount: 2, unavailableCount: 0, memberFingerprint: "a".repeat(64) };
      const priorCoverage = kind === "legacy" ? undefined
        : kind === "changed" ? { ...coverage, memberFingerprint: "b".repeat(64) }
          : kind === "partial" ? { ...coverage, complete: false, observedCount: 1, unavailableCount: 1 }
            : kind === "counts-only" ? { complete: true, observedCount: 2, unavailableCount: 0 }
              : coverage;
      const insert = digestInsert(sqlite);
      insert.run(day - 2 * 86400 + 3600, JSON.stringify({
        aggregateUniverse: "core-stablecoins-v1", totalMcapUsd: 90e9, supplyCoverage: priorCoverage,
      }));
      insert.run(day + 3600, JSON.stringify({
        aggregateUniverse: kind === "universe-changed" ? "core-stablecoins-v2" : "core-stablecoins-v1",
        totalMcapUsd: 100e9, supplyCoverage: coverage,
      }));
      const body = await parsedSnapshot(db, "2026-10-01");
      expect(body.comparison).toEqual({
        fromDate: "2026-09-29", toDate: "2026-10-01", supplyComparable: kind === "matched",
      });
    },
  );

  it.each([true, false])("keeps weekly first-to-last endpoint semantics only with known dates (%s)", async (dated) => {
    const { sqlite, db } = fixtures.open();
    const supplyCoverage = { complete: true, observedCount: 2, unavailableCount: 0, memberFingerprint: "a".repeat(64) };
    sqlite.prepare("INSERT INTO daily_digest (generated_at, digest_text, digest_meta, input_data) VALUES (?, '', ?, ?)")
      .run(Date.parse("2026-10-05T08:00:00Z") / 1000, '{"type":"weekly"}', JSON.stringify({
        dailyDigests: [
          { ...(dated ? { date: "2026-09-29" } : {}), inputData: { aggregateUniverse: "core-stablecoins-v1", totalMcapUsd: 90e9, supplyCoverage } },
          { ...(dated ? { date: "2026-10-05" } : {}), inputData: { aggregateUniverse: "core-stablecoins-v1", totalMcapUsd: 100e9, supplyCoverage } },
        ],
      }));
    const body = await parsedSnapshot(db, "2026-10-05-weekly");
    expect(body.inputData?.totalMcapUsd).toBe(100e9);
    expect(body.prevInputData?.totalMcapUsd).toBe(90e9);
    expect(body.comparison).toEqual(dated
      ? { fromDate: "2026-09-29", toDate: "2026-10-05", supplyComparable: true } : null);
  });

  it("excludes disputed and false_positive depeg episodes and preserves lenient snapshot sections", async () => {
    const { sqlite, db } = fixtures.open();
    digestInsert(sqlite).run(dayStart + 3600, JSON.stringify({
      totalMcapUsd: null, stabilityIndex: { score: 86, band: "STEADY", components: { severity: 1, breadth: 2, trend: 0 } },
      activeDepegCount: 1, topDepegs: [{ stablecoinId: "usdc-circle", symbol: "USDC", bps: -120, mcapUsd: 30e9 }],
    }));
    const insDepeg = sqlite.prepare(`INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peg_reference) VALUES (?, ?, 'TEST', 'peggedUSD', 'below', ?, ?, NULL, 1, 1)`);
    insDepeg.run(1, "clean", -400, dayStart);
    insDepeg.run(2, "disputed-coin", -900, dayStart);
    insDepeg.run(3, "fp-coin", -800, dayStart);
    const insProv = sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, audit_verdict, public_json, created_at, updated_at) VALUES (?, 'replay', ?, '{}', 1, 1)");
    insProv.run(2, "disputed");
    insProv.run(3, "false_positive");
    const body = await parsedSnapshot(db, todayStr);
    expect(body.depegEvents.map((e) => e.stablecoinId)).toEqual(["clean"]);
    expect(body.inputData?.totalMcapUsd).toBeUndefined();
    expect(body.inputData?.stabilityIndex?.score).toBe(86);
  });

  it("populates weeklySummary from WeeklyInputData for -weekly snapshots", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO daily_digest (generated_at, digest_text, digest_meta, input_data) VALUES (?, '', '{\"type\":\"weekly\"}', ?)")
      .run(Date.parse("2026-10-05T08:00:00Z") / 1000, JSON.stringify({
        weekStartDate: "2026-09-29", weekEndDate: "2026-10-05",
        dailyDigests: [{ date: "2026-10-05", inputData: { totalMcapUsd: 100e9 } }],
        psiRange: { min: 82, max: 91, start: 84, end: 90, observationDays: 7, dominantBand: "STEADY" },
        mcapRange: { start: 95e9, end: 100e9, netChange: 5e9, pctChange: 5.26 },
        gaugeRange: { min: -12, max: 4 }, uniqueDepegSignalsThisWeek: 3,
        totalBlacklistEventsThisWeek: 12, totalBlacklistAmountUsd: 4e6, blacklistUnpricedEventCount: 0,
        forwardLookScoreboard: { hit: 2, missed: 1, pending: 1, expired: 0, unavailable: 0 },
        weeklySignals: { riskLeaderboard: [{ id: "w1", kind: "depeg", label: "USDC slip", symbols: ["USDC"], date: "2026-10-04", carriedOver: true }] },
        degradedSourcesThisWeek: ["yield"],
      }));
    // Weekly editions carry their summaries and can be served without either daily event source.
    sqlite.exec("DROP VIEW depeg_events_with_provenance; DROP TABLE blacklist_events");
    const body = await parsedSnapshot(db, "2026-10-05-weekly");
    expect(body.weeklySummary).toMatchObject({
      weekStart: "2026-09-29", weekEnd: "2026-10-05", dailyEditionCount: 1, uniqueDepegSignals: 3, degradedSources: ["yield"],
      psiRange: { min: 82, max: 91, dominantBand: "STEADY", observedDays: 7 }, mcapRange: { startUsd: 95e9, endUsd: 100e9, changeUsd: 5e9 },
      gaugeRange: { min: -12, max: 4 }, blacklistSummary: { totalEvents: 12, knownAmountUsd: 4e6, coverageComplete: true },
      forwardLookScoreboard: { hit: 2, missed: 1, pending: 1, expired: 0, unavailable: 0 }, topRiskSignals: [{ id: "w1", kind: "depeg", carriedOver: true }],
    });
  });

  it("orders snapshot depeg events by absolute deviation", async () => {
    const { sqlite, db } = fixtures.open();
    digestInsert(sqlite).run(dayStart + 3600, JSON.stringify({ totalMcapUsd: 100e9 }));
    const insert = sqlite.prepare(`INSERT INTO depeg_events
      (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peg_reference)
      VALUES (?, 'TEST', 'peggedUSD', ?, ?, ?, ?, 1, 1)`);
    insert.run("small", "above", 100, dayStart, null);
    insert.run("negative", "below", -900, dayStart - 100, null);
    insert.run("positive", "above", 500, dayStart, null);
    insert.run("future", "below", -2000, dayStart + 86400, null);
    insert.run("closed", "below", -3000, dayStart - 1000, dayStart - 1);
    const body = await readJsonResponse<{ depegEvents: { stablecoinId: string; peakDeviationBps: number }[] }>(
      await snapshot(db, todayStr), 200);
    expect(body.depegEvents.map((event) => [event.stablecoinId, event.peakDeviationBps]))
      .toEqual([["negative", -900], ["positive", 500], ["small", 100]]);
  });

  it("counts the full daily blacklist cohort beyond the 50-row sample with partial valuation", async () => {
    const { sqlite, db, day } = seedOctoberDigest();
    const insert = blacklistInsert(sqlite);
    for (let i = 0; i < 52; i++) insert.run(`event-${i}`, `address-${i}`, `tx-${i}`, 1, day + i, i < 50 ? 10 : null, null);
    insert.run("suppressed", "other", "other", 1, day + 60, 1000, "duplicate");
    insert.run("outside", "outside", "outside", 1, day + 86400, 1000, null);
    const body = await readJsonResponse<{ blacklistEvents: Array<{ address: string }>; blacklistSummary: Record<string, unknown> }>(await snapshot(db, "2026-10-01"), 200);
    expect(body.blacklistEvents).toHaveLength(50);
    expect(body.blacklistEvents[0].address).toBe("address-51");
    expect(body.blacklistSummary).toEqual({ totalEvents: 52, knownAmountUsd: 500, valuedEvents: 50, unavailableAmountEvents: 2 });
  });

  it("counts one canonical blacklist log identity once in the full-day summary and sample", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-02T06:00:00Z"));
    const { sqlite, db, day } = seedOctoberDigest();
    const insert = blacklistInsert(sqlite);
    insert.run("ethereum-0xfeed-0xa", "0xaaa1", "0xfeed", 21_000_001, day + 7200, 4e6, null);
    insert.run("ethereum-0xfeed-10", "0xaaa1", "0xfeed", 21_000_001, day + 7200, 4e6, null);
    insert.run("ethereum-0xbeef-1", "0xbbb2", "0xbeef", 21_000_002, day + 10800, 1e6, null);
    const body = await parsedSnapshot(db, "2026-10-01");
    expect(body.blacklistSummary).toEqual({ totalEvents: 2, knownAmountUsd: 5e6, valuedEvents: 2, unavailableAmountEvents: 0 });
    expect(body.blacklistEvents.map((e) => [e.address, e.amountUsdAtEvent])).toEqual([["0xbbb2", 1e6], ["0xaaa1", 4e6]]);
  });

  it("withholds an open day's blacklist total and archive profile until the day closes", async () => {
    const day = Date.parse("2026-10-01T00:00:00Z") / 1000;
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-10-01T10:00:00Z"));
    const { sqlite, db } = fixtures.open();
    digestInsert(sqlite).run(day + 29100, JSON.stringify({ totalMcapUsd: 100e9 }));
    digestInsert(sqlite).run(day - 86400 + 29100, JSON.stringify({ totalMcapUsd: 99e9 }));
    const insert = blacklistInsert(sqlite);
    insert.run("o1", "a1", "t1", 1, day + 7200, 4e6, null);
    insert.run("o2", "a2", "t2", 1, day + 18000, 4e6, null);
    insert.run("o3", "a3", "t3", 1, day + 32400, 4e6, null);
    insert.run("c1", "ac", "tc", 1, day - 86400 + 10800, 1e6, null);

    const open = await snapshot(db, "2026-10-01");
    expect((await readJsonResponse<{ blacklistSummary?: unknown }>(open, 200)).blacklistSummary).toBeUndefined();
    expect(open.headers.get("Cache-Control")).not.toBe(API_CACHE_PROFILES.archive);

    const closed = await snapshot(db, "2026-09-30");
    expect((await readJsonResponse<{ blacklistSummary?: unknown }>(closed, 200)).blacklistSummary)
      .toEqual({ totalEvents: 1, knownAmountUsd: 1e6, valuedEvents: 1, unavailableAmountEvents: 0 });
    expect(closed.headers.get("Cache-Control")).toBe(API_CACHE_PROFILES.archive);

    const weeklyInsert = sqlite.prepare("INSERT INTO daily_digest (generated_at, digest_text, digest_title, digest_meta, input_data) VALUES (?, '', 'W', ?, ?)");
    weeklyInsert.run(day + 30_000, JSON.stringify({ type: "weekly" }), JSON.stringify({ dailyDigests: [] }));
    weeklyInsert.run(day - 86400 + 30_000, JSON.stringify({ type: "weekly" }), JSON.stringify({ dailyDigests: [] }));
    expect((await snapshot(db, "2026-10-01-weekly")).headers.get("Cache-Control")).toBe(API_CACHE_PROFILES.standard);
    expect((await snapshot(db, "2026-09-30-weekly")).headers.get("Cache-Control")).toBe(API_CACHE_PROFILES.archive);
  });

  it("preserves unknown legacy weekly blacklist completeness, PSI observation count, and undated risk signals", async () => {
    const day = Date.parse("2026-10-05T00:00:00Z") / 1000;
    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO daily_digest (generated_at, digest_text, digest_title, digest_meta, input_data) VALUES (?, '', 'W', ?, ?)")
      .run(day + 30_000, JSON.stringify({ type: "weekly" }), JSON.stringify({
        weekStartDate: "2026-09-29", weekEndDate: "2026-10-05", dailyDigests: [],
        psiRange: { min: 90.1, max: 94.2, start: 91, end: 93, dominantBand: "BEDROCK" },
        totalBlacklistEventsThisWeek: 4, totalBlacklistAmountUsd: 12e6,
        weeklySignals: { riskLeaderboard: [{ id: "sig:1", kind: "depeg", label: "Resolved depeg", symbols: ["USDT"] }] },
      }));
    const body = await parsedSnapshot(db, "2026-10-05-weekly");
    expect(body.weeklySummary?.psiRange).toMatchObject({ min: 90.1, max: 94.2, observedDays: null });
    expect(body.weeklySummary?.blacklistSummary).toEqual({
      totalEvents: 4, knownAmountUsd: 12e6, coverageComplete: false, unavailableReason: "unpriced count not recorded",
    });
    expect(body.weeklySummary?.topRiskSignals?.[0]?.date).toBeUndefined();
  });
});
