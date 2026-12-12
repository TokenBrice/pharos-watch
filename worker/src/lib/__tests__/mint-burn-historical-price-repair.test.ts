import { DatabaseSync } from "node:sqlite";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { D1Database } from "@cloudflare/workers-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import * as exclusions from "../defillama-contract-quote-exclusions";
import { drainMintBurnMaterializationDebt } from "../mint-burn-pipeline/materialization-debt";
import {
  productionHistoricalMintPriceSourceLoader,
  repairHistoricalMintBurnPrices,
  resolveHistoricalMintPrice,
  type HistoricalMintPriceSourceLoader,
} from "../mint-burn-historical-price-repair";

const DAY = 86_400;
const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); });

interface SqliteD1 extends D1Database {
  sqlite: DatabaseSync;
}

function makeSqliteD1(): SqliteD1 {
  const { sqlite, db } = fixtures.open();
  return Object.assign(db, { sqlite }) as SqliteD1;
}

function insertEvent(
  db: SqliteD1,
  input: { id: string; stablecoinId: string; timestamp: number; amount?: number; chainId?: string },
): void {
  db.sqlite
    .prepare(
      `INSERT INTO mint_burn_events
       (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd,
        counterparty, tx_hash, block_number, timestamp, explorer_tx_url,
        price_used, price_timestamp, price_source, burn_type, burn_review_reason, flow_type)
       VALUES (?, ?, 'USDT', ?, 'mint', ?, NULL, NULL, ?, 1, ?, ?, NULL, NULL, NULL, NULL, NULL, 'standard')`,
    )
    .run(
      input.id,
      input.stablecoinId,
      input.chainId ?? "ethereum",
      input.amount ?? 100,
      `0x${input.id.padStart(64, "0")}`,
      input.timestamp,
      `https://etherscan.io/tx/${input.id}`,
    );
}

function availableLoader(price: number, timestamp: number): HistoricalMintPriceSourceLoader {
  return {
    loadCoinGecko: async () => ({
      source: "repair:coingecko-market-chart-event-day",
      status: "available",
      points: [{ timestamp, price }],
    }),
    loadDefiLlama: async ({ source }) => ({ source, status: "empty", points: [] }),
  };
}

describe("historical mint/burn price repair", () => {
  it("prefers admitted supply history and persists its actual observation clock", () => {
    const meta = TRACKED_META_BY_ID.get("usdt-tether");
    expect(meta).toBeDefined();
    const eventTimestamp = 1_800_000_000;
    const outcome = resolveHistoricalMintPrice({
      meta: meta!,
      eventTimestamp,
      supplyHistory: [{ snapshotDate: Math.floor(eventTimestamp / DAY) * DAY, price: 0.998, observedAt: eventTimestamp - 30 }],
      sourceResults: [
        {
          source: "repair:coingecko-market-chart-event-day",
          status: "available",
          points: [{ timestamp: eventTimestamp, price: 1.01 }],
        },
      ],
    });

    expect(outcome.resolution).toEqual({
      price: 0.998,
      priceTimestamp: eventTimestamp - 30,
      priceSource: "repair:supply-history-event-day",
    });
  });

  it.each([
    { name: "NULL clock", price: 1, clock: null },
    { name: "out-of-window clock", price: 1, clock: 1_800_000_000 - DAY - 1 },
    { name: "future clock", price: 1, clock: 1_800_000_060, assessedAtSec: 1_800_000_030 },
    { name: "invalid price", price: 100, clock: 1_800_000_000 },
  ])("falls back to providers for a supply snapshot with $name without overwriting valued peers", async ({ price, clock, assessedAtSec }) => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "needs-repair", stablecoinId: "usdc-circle", timestamp, amount: 20 });
    insertEvent(db, { id: "already-valued", stablecoinId: "usdc-circle", timestamp, amount: 100 });
    db.sqlite.prepare("UPDATE mint_burn_events SET amount_usd = 99, price_timestamp = ? WHERE id = 'already-valued'")
      .run(timestamp - 100);
    db.sqlite.prepare(`INSERT INTO supply_history
      (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at) VALUES ('usdc-circle', ?, 1000, ?, ?)`)
      .run(Math.floor(timestamp / DAY) * DAY, price, clock);
    const loader = availableLoader(1, timestamp - 60);
    const sourceLoader = { ...loader, loadCoinGecko: vi.fn(loader.loadCoinGecko) };
    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: false, operatorRunId: "clock-repair", timeTravelBookmark: "clock-bookmark",
      sourceLoader, nowSec: assessedAtSec ?? timestamp + DAY,
    });
    expect(sourceLoader.loadCoinGecko).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ recovered: 1, classifiedIrreducible: 0, aggregateVerificationPassed: true });
    expect(db.sqlite.prepare("SELECT amount_usd, price_timestamp FROM mint_burn_events WHERE id = 'needs-repair'").get())
      .toEqual({ amount_usd: 20, price_timestamp: timestamp - 60 });
    expect(db.sqlite.prepare("SELECT amount_usd, price_timestamp FROM mint_burn_events WHERE id = 'already-valued'").get())
      .toEqual({ amount_usd: 99, price_timestamp: timestamp - 100 });
  });

  it("uses an adjacent snapshot only through its admitted actual clock, including the 24h boundary", async () => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "clocked-snapshot", stablecoinId: "usdc-circle", timestamp });
    db.sqlite.prepare(`INSERT INTO supply_history
      (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at) VALUES ('usdc-circle', ?, 1000, 1, ?)`)
      .run(Math.floor(timestamp / DAY) * DAY - DAY, timestamp - DAY);
    const sourceLoader: HistoricalMintPriceSourceLoader = { loadCoinGecko: vi.fn(), loadDefiLlama: vi.fn() };
    await repairHistoricalMintBurnPrices(db, {
      dryRun: false, operatorRunId: "valid-clock", timeTravelBookmark: "valid-clock-bookmark",
      sourceLoader, nowSec: timestamp + DAY,
    });
    expect(sourceLoader.loadCoinGecko).not.toHaveBeenCalled();
    expect(sourceLoader.loadDefiLlama).not.toHaveBeenCalled();
    expect(db.sqlite.prepare("SELECT amount_usd, price_timestamp, price_source FROM mint_burn_events").get())
      .toEqual({ amount_usd: 100, price_timestamp: timestamp - DAY, price_source: "repair:supply-history-event-day" });
  });

  it("chooses the nearest valid point on the event day and never uses an adjacent-day spot", () => {
    const meta = TRACKED_META_BY_ID.get("usdt-tether")!;
    const eventDay = 1_799_971_200;
    const eventTimestamp = eventDay + 12 * 3600;
    const outcome = resolveHistoricalMintPrice({
      meta,
      eventTimestamp,
      sourceResults: [
        {
          source: "repair:coingecko-market-chart-event-day",
          status: "available",
          points: [
            { timestamp: eventDay - 1, price: 0.9 },
            { timestamp: eventDay + 3 * 3600, price: 0.995 },
            { timestamp: eventDay + 11 * 3600, price: 1.001 },
            { timestamp: eventDay + DAY, price: 0.8 },
          ],
        },
      ],
    });

    expect(outcome.resolution).toMatchObject({
      price: 1.001,
      priceTimestamp: eventDay + 11 * 3600,
      priceSource: "repair:coingecko-market-chart-event-day",
    });
  });

  it("classifies a definitive empty event-day search as irreducible and transient provider failure as retryable", () => {
    const meta = TRACKED_META_BY_ID.get("usdt-tether")!;
    expect(
      resolveHistoricalMintPrice({
        meta,
        eventTimestamp: 1_800_000_000,
        sourceResults: [{ source: "cg", status: "empty", points: [] }],
      }),
    ).toMatchObject({
      resolution: null,
      disposition: "irreducible",
      reason: "no-valid-event-day-price:cg",
    });
    expect(
      resolveHistoricalMintPrice({
        meta,
        eventTimestamp: 1_800_000_000,
        sourceResults: [{ source: "cg", status: "unavailable", points: [], detail: "http-429" }],
      }),
    ).toMatchObject({
      resolution: null,
      disposition: "retry",
      reason: "event-day-source-temporarily-unavailable:cg:http-429",
    });
  });

  it("chunks a coin-wide DefiLlama span so an event beyond day 800 cannot be falsely irreducible", async () => {
    const db = makeSqliteD1();
    const earlyDay = Date.parse("2020-01-01T00:00:00.000Z") / 1000;
    const lateDay = earlyDay + 900 * DAY;
    const earlyTimestamp = earlyDay + 12 * 3600;
    const lateTimestamp = lateDay + 12 * 3600;
    const latePriceTimestamp = lateDay + 11 * 3600;
    const geckoWindows: Array<{ start: number; span: number }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const requestUrl = input instanceof Request ? input.url : String(input);
      const url = new URL(requestUrl);
      if (url.pathname.includes("/coins/tether/market_chart/range")) {
        return new Response(JSON.stringify({ prices: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const chartMarker = "/chart/";
      const chartIndex = url.pathname.indexOf(chartMarker);
      if (chartIndex >= 0) {
        const coinId = decodeURIComponent(url.pathname.slice(chartIndex + chartMarker.length));
        const start = Number(url.searchParams.get("start"));
        const span = Number(url.searchParams.get("span"));
        if (coinId === "coingecko:tether") geckoWindows.push({ start, span });
        const windowEnd = start + span * DAY;
        const prices = coinId === "coingecko:tether"
          && latePriceTimestamp >= start
          && latePriceTimestamp < windowEnd
          ? [{ timestamp: latePriceTimestamp, price: 0.999 }]
          : [];
        return new Response(JSON.stringify({ coins: { [coinId]: { prices } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected historical repair URL: ${requestUrl}`);
    });

    insertEvent(db, { id: "event-before-800", stablecoinId: "usdt-tether", timestamp: earlyTimestamp });
    insertEvent(db, { id: "event-after-800", stablecoinId: "usdt-tether", timestamp: lateTimestamp });

    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: true,
      limit: 2,
      nowSec: lateDay + DAY,
    });

    expect(geckoWindows).toEqual([
      { start: earlyDay, span: 800 },
      { start: earlyDay + 800 * DAY, span: 102 },
    ]);
    expect(result).toMatchObject({
      selected: 2,
      recovered: 1,
      classifiedIrreducible: 1,
      deferredForRetry: 0,
    });
    expect(result.dispositions.find((row) => row.eventId === "event-after-800")).toMatchObject({
      disposition: "recover",
      price: 0.999,
      priceTimestamp: latePriceTimestamp,
      priceSource: "repair:defillama-gecko-chart-event-day:tether",
      reason: null,
    });
    expect(result.dispositions.find((row) => row.eventId === "event-before-800")).toMatchObject({
      disposition: "irreducible",
    });
  });

  it("returns an unavailable source instead of querying beyond the bounded DefiLlama window budget", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const sourceResult = await productionHistoricalMintPriceSourceLoader.loadDefiLlama({
      coinId: "coingecko:tether",
      source: "repair:defillama-gecko-chart-event-day:tether",
      startSec: 0,
      endSec: 7_000 * DAY,
    });

    expect(sourceResult).toMatchObject({
      status: "unavailable",
      points: [],
      detail: "range-exceeds-window-budget:8x800d",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(resolveHistoricalMintPrice({
      meta: TRACKED_META_BY_ID.get("usdt-tether")!,
      eventTimestamp: 6_900 * DAY,
      sourceResults: [sourceResult],
    })).toMatchObject({
      resolution: null,
      disposition: "retry",
    });
  });

  it("rebuilds and verifies hourly aggregates before finalizing recovery, then reruns idempotently", async () => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    const repairedHour = Math.floor(timestamp / 3600) * 3600;
    const preservedHour = repairedHour - 30 * DAY;
    insertEvent(db, { id: "event-1", stablecoinId: "usdt-tether", timestamp });
    db.sqlite.exec(`
      INSERT INTO mint_burn_hourly
        (stablecoin_id, chain_id, hour_ts, mint_count, burn_count,
         mint_volume_usd, burn_volume_usd, net_flow_usd)
      VALUES
        ('usdt-tether', 'ethereum', ${repairedHour}, 1, 0, 0, 0, 0),
        ('usdt-tether', 'ethereum', ${preservedHour}, 7, 3, 700, 300, 400);
    `);

    const first = await repairHistoricalMintBurnPrices(db, {
      dryRun: false,
      operatorRunId: "repair-run-1",
      timeTravelBookmark: "bookmark-1",
      sourceLoader: availableLoader(0.997, timestamp - 60),
      nowSec: timestamp + DAY,
    });
    expect(first).toMatchObject({
      selected: 1,
      recovered: 1,
      classifiedIrreducible: 0,
      aggregateCoinsRebuilt: ["usdt-tether"],
      aggregateVerificationPassed: true,
    });
    expect(
      db.sqlite
        .prepare(
          `SELECT amount_usd, price_used, price_timestamp, price_source, price_repair_status
           FROM mint_burn_events WHERE id = 'event-1'`,
        )
        .get(),
    ).toEqual({
      amount_usd: 99.7,
      price_used: 0.997,
      price_timestamp: timestamp - 60,
      price_source: "repair:coingecko-market-chart-event-day",
      price_repair_status: "recovered",
    });
    expect(
      db.sqlite
        .prepare(
          `SELECT mint_count, mint_unpriced_event_count, burn_unpriced_event_count, mint_volume_usd, net_flow_usd
           FROM mint_burn_hourly
           WHERE stablecoin_id = 'usdt-tether' AND hour_ts = ${repairedHour}`,
        )
        .get(),
    ).toEqual({
      mint_count: 1,
      mint_unpriced_event_count: 0,
      burn_unpriced_event_count: 0,
      mint_volume_usd: 99.7,
      net_flow_usd: 99.7,
    });
    expect(db.sqlite.prepare(`SELECT mint_unresolved_event_count, burn_unresolved_event_count
      FROM mint_burn_hourly WHERE hour_ts = ?`).get(repairedHour))
      .toEqual({ mint_unresolved_event_count: null, burn_unresolved_event_count: null });
    // The untouched legacy bucket keeps unrecorded (unknown) coverage; nothing defaults it to complete.
    expect(
      db.sqlite
        .prepare(
          `SELECT mint_count, burn_count, mint_unpriced_event_count, burn_unpriced_event_count,
                  mint_volume_usd, burn_volume_usd, net_flow_usd
           FROM mint_burn_hourly
           WHERE stablecoin_id = 'usdt-tether' AND hour_ts = ${preservedHour}`,
        )
        .get(),
    ).toEqual({
      mint_count: 7,
      burn_count: 3,
      mint_unpriced_event_count: null,
      burn_unpriced_event_count: null,
      mint_volume_usd: 700,
      burn_volume_usd: 300,
      net_flow_usd: 400,
    });

    const second = await repairHistoricalMintBurnPrices(db, {
      dryRun: false,
      operatorRunId: "repair-run-2",
      timeTravelBookmark: "bookmark-1",
      sourceLoader: availableLoader(1.1, timestamp),
      nowSec: timestamp + 2 * DAY,
    });
    expect(second).toMatchObject({ selected: 0, recovered: 0, aggregateCoinsRebuilt: [] });
    expect(db.sqlite.prepare("SELECT amount_usd FROM mint_burn_events WHERE id = 'event-1'").get()).toEqual({
      amount_usd: 99.7,
    });
    expect(
      db.sqlite
        .prepare("SELECT price_repair_run_id, price_repair_bookmark FROM mint_burn_events WHERE id = 'event-1'")
        .get(),
    ).toEqual({ price_repair_run_id: "repair-run-1", price_repair_bookmark: "bookmark-1" });
  });

  it("recovers and rebuilds through a nonreturning operator D1 client", async () => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "event-1", stablecoinId: "usdt-tether", timestamp });
    insertEvent(db, { id: "review-burn", stablecoinId: "usdt-tether", timestamp: timestamp + 1 });
    db.sqlite.exec(`UPDATE mint_burn_events SET direction = 'burn', burn_type = 'review_required', amount_usd = 100
      WHERE id = 'review-burn'`);
    db.sqlite.prepare(`INSERT INTO mint_burn_hourly
      (stablecoin_id, chain_id, hour_ts, mint_unresolved_event_count, burn_unresolved_event_count)
      VALUES ('usdt-tether', 'ethereum', ?, 0, 1)`).run(Math.floor(timestamp / 3600) * 3600);
    // The operator backfill facade rejects RETURNING writes in its batches.
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (/\bRETURNING\b/i.test(sql)) throw new Error("backfill-d1-batch-requires-nonreturning-writes");
      return prepare(sql);
    }) as typeof db.prepare;
    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: false,
      operatorRunId: "operator-run",
      timeTravelBookmark: "operator-bookmark",
      sourceLoader: availableLoader(0.997, timestamp - 60),
      nowSec: timestamp + DAY,
    });
    expect(result).toMatchObject({
      recovered: 1,
      aggregateCoinsRebuilt: ["usdt-tether"],
      aggregateVerificationPassed: true,
    });
    expect(db.sqlite.prepare("SELECT mint_unresolved_event_count, burn_unresolved_event_count FROM mint_burn_hourly").get())
      .toEqual({ mint_unresolved_event_count: 0, burn_unresolved_event_count: 1 });
  });

  it("resumes an interrupted pending-aggregate repair without refetching historical prices", async () => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "event-resume", stablecoinId: "usdt-tether", timestamp, amount: 10 });
    db.sqlite
      .prepare(
        `UPDATE mint_burn_events
         SET amount_usd = 9.9,
             price_used = 0.99,
             price_timestamp = ?,
             price_source = 'repair:coingecko-market-chart-event-day',
             price_repair_status = 'pending_aggregate'
         WHERE id = 'event-resume'`,
      )
      .run(timestamp - 30);
    const sourceLoader: HistoricalMintPriceSourceLoader = {
      loadCoinGecko: vi.fn(),
      loadDefiLlama: vi.fn(),
    };

    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: false,
      operatorRunId: "repair-resume",
      timeTravelBookmark: "bookmark-resume",
      sourceLoader,
      nowSec: timestamp + DAY,
    });

    expect(result).toMatchObject({
      selected: 0,
      recovered: 0,
      aggregateCoinsRebuilt: ["usdt-tether"],
      aggregateVerificationPassed: true,
      backlog: { pendingAggregate: 0 },
    });
    expect(sourceLoader.loadCoinGecko).not.toHaveBeenCalled();
    expect(sourceLoader.loadDefiLlama).not.toHaveBeenCalled();
    expect(
      db.sqlite.prepare("SELECT price_repair_status FROM mint_burn_events WHERE id = 'event-resume'").get(),
    ).toEqual({ price_repair_status: "recovered" });
  });

  it("rebuilds the seeded durable page when legacy hour order differs from coin order", async () => {
    const db = makeSqliteD1();
    const firstHour = 1_799_996_400;
    for (let index = 0; index < 500; index++) {
      insertEvent(db, { id: `old-${index}`, stablecoinId: "usdt-tether", timestamp: firstHour + index * 3600 + 1 });
    }
    insertEvent(db, { id: "newer", stablecoinId: "usdc-circle", timestamp: firstHour + 500 * 3600 + 1 });
    db.sqlite.prepare("UPDATE mint_burn_events SET amount_usd = 100, price_repair_status = 'pending_aggregate'").run();
    const options = {
      dryRun: false, operatorRunId: "bounded-resume", timeTravelBookmark: "bounded-bookmark",
      nowSec: firstHour + 501 * 3600,
    };
    const first = await repairHistoricalMintBurnPrices(db, options);
    expect(first.aggregateCoinsRebuilt).toEqual(["usdt-tether"]);
    expect(first.backlog.pendingAggregate).toBe(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM mint_burn_hourly").get()).toEqual({ count: 500 });
    expect(db.sqlite.prepare("SELECT price_repair_status FROM mint_burn_events WHERE id = 'newer'").get())
      .toEqual({ price_repair_status: "pending_aggregate" });
    expect(db.sqlite.prepare("SELECT * FROM mint_burn_dirty_hours").all()).toEqual([]);
    const second = await repairHistoricalMintBurnPrices(db, options);
    expect(second.aggregateCoinsRebuilt).toEqual(["usdc-circle"]);
    expect(second.backlog.pendingAggregate).toBe(0);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM mint_burn_hourly").get()).toEqual({ count: 501 });
  });

  it.each(["source", "rebuild"])("retains recoverable state after a historical %s transaction fails", async (failure) => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "interrupted", stablecoinId: "usdt-tether", timestamp });
    const failingDb = createSqliteD1(db.sqlite, { onRun(sql) {
      if ((failure === "source" && sql.includes("SET amount_usd = ?"))
        || (failure === "rebuild" && sql.includes("DELETE FROM mint_burn_dirty_hours"))) {
        throw new Error("interrupted repair");
      }
    } });
    await expect(repairHistoricalMintBurnPrices(failingDb, {
      dryRun: false, operatorRunId: "original-run", timeTravelBookmark: "original-bookmark",
      sourceLoader: availableLoader(1, timestamp), nowSec: timestamp + DAY,
    })).rejects.toThrow("interrupted repair");
    expect(db.sqlite.prepare("SELECT amount_usd, price_repair_status FROM mint_burn_events").get())
      .toEqual({ amount_usd: failure === "source" ? null : 100,
        price_repair_status: failure === "source" ? null : "pending_aggregate" });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM mint_burn_dirty_hours").get())
      .toEqual({ count: failure === "source" ? 0 : 1 });
    expect(db.sqlite.prepare("SELECT * FROM mint_burn_hourly").all()).toEqual([]);
    if (failure === "rebuild") {
      await drainMintBurnMaterializationDebt(db);
      expect(db.sqlite.prepare(`SELECT price_repair_status, price_repair_run_id, price_repair_bookmark,
        price_timestamp, price_source FROM mint_burn_events`).get())
        .toEqual({ price_repair_status: "recovered", price_repair_run_id: "original-run",
          price_repair_bookmark: "original-bookmark", price_timestamp: timestamp,
          price_source: "repair:coingecko-market-chart-event-day" });
      expect(db.sqlite.prepare("SELECT mint_volume_usd FROM mint_burn_hourly").get())
        .toEqual({ mint_volume_usd: 100 });
      expect(db.sqlite.prepare("SELECT * FROM mint_burn_dirty_hours").all()).toEqual([]);
    }
  });

  it("persists an explicit irreducible classification without inventing a current price", async () => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "event-2", stablecoinId: "usdt-tether", timestamp });
    const emptyLoader: HistoricalMintPriceSourceLoader = {
      loadCoinGecko: async () => ({ source: "cg", status: "empty", points: [] }),
      loadDefiLlama: async ({ source }) => ({ source, status: "empty", points: [] }),
    };

    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: false,
      operatorRunId: "repair-irreducible",
      timeTravelBookmark: "bookmark-irreducible",
      sourceLoader: emptyLoader,
      nowSec: timestamp + DAY,
    });
    expect(result).toMatchObject({
      selected: 1,
      recovered: 0,
      classifiedIrreducible: 1,
      aggregateCoinsRebuilt: [],
      backlog: { unclassified: 0, irreducible: 1, totalNullUsd: 1 },
    });
    const row = db.sqlite
      .prepare(
        `SELECT amount_usd, price_used, price_source, price_repair_status, price_repair_reason
         FROM mint_burn_events WHERE id = 'event-2'`,
      )
      .get();
    expect(row).toMatchObject({
      amount_usd: null,
      price_used: null,
      price_source: null,
      price_repair_status: "irreducible",
    });
    expect(String(row?.price_repair_reason)).toContain("no-valid-event-day-price");
  });

  it("allows the alUSDb Base chart while skipping only the excluded asset's contract chart", async () => {
    const isExcluded = exclusions.isDefiLlamaContractQuoteExcluded;
    vi.spyOn(exclusions, "isDefiLlamaContractQuoteExcluded")
      .mockImplementation(id => id === "usdt-tether" || isExcluded(id));
    const alusdbKey = "base:0x877014e21c32fea108b6a1f45f367efc9a2d9b9f";
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "event-alusdb", stablecoinId: "alusdb-alchemix", chainId: "base", timestamp });
    insertEvent(db, { id: "event-usdt", stablecoinId: "usdt-tether", timestamp });
    const loadCoinGecko = vi.fn<HistoricalMintPriceSourceLoader["loadCoinGecko"]>(
      async () => ({ source: "cg", status: "empty", points: [] }),
    );
    const loadDefiLlama = vi.fn<HistoricalMintPriceSourceLoader["loadDefiLlama"]>(
      async ({ source, coinId }) => coinId === alusdbKey
        ? { source, status: "available", points: [{ timestamp, price: 0.9917 }] }
        : { source, status: "empty", points: [] },
    );

    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: true,
      sourceLoader: { loadCoinGecko, loadDefiLlama },
      nowSec: timestamp + DAY,
    });

    expect(loadCoinGecko.mock.calls.map(([input]) => input.meta.id).sort()).toEqual(["alusdb-alchemix", "usdt-tether"]);
    const coinIds = loadDefiLlama.mock.calls.map(([input]) => input.coinId);
    expect(coinIds.sort()).toEqual([alusdbKey, "coingecko:alchemix-alusdb", "coingecko:tether"]);
    expect(result).toMatchObject({ recovered: 1, classifiedIrreducible: 1 });
  });

  it("keeps dry-run read-only while reporting the bounded repair plan", async () => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    insertEvent(db, { id: "event-3", stablecoinId: "usdt-tether", timestamp });
    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: true,
      limit: 1,
      sourceLoader: availableLoader(1, timestamp),
    });
    expect(result).toMatchObject({
      dryRun: true,
      limit: 1,
      selected: 1,
      recovered: 1,
      aggregateCoinsRebuilt: ["usdt-tether"],
    });
    expect(
      db.sqlite.prepare("SELECT amount_usd, price_repair_status FROM mint_burn_events WHERE id = 'event-3'").get(),
    ).toEqual({ amount_usd: null, price_repair_status: null });
  });

  it("repairs a limit=500 page spanning 101 coins without exceeding D1's bound-parameter limit", async () => {
    const db = makeSqliteD1();
    const timestamp = 1_800_000_000;
    const snapshotDate = Math.floor(timestamp / DAY) * DAY;
    const coinIds = [...TRACKED_META_BY_ID.values()]
      .filter((meta) => meta.flags.pegCurrency === "USD")
      .slice(0, 101)
      .map((meta) => meta.id);
    expect(coinIds).toHaveLength(101);
    for (const [index, stablecoinId] of coinIds.entries()) {
      insertEvent(db, { id: `wide-page-${index}`, stablecoinId, timestamp });
      db.sqlite.prepare(`INSERT INTO supply_history
        (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at)
        VALUES (?, ?, 1000, 1, ?)`).run(stablecoinId, snapshotDate, timestamp - 60);
    }
    const sourceLoader: HistoricalMintPriceSourceLoader = { loadCoinGecko: vi.fn(), loadDefiLlama: vi.fn() };

    const result = await repairHistoricalMintBurnPrices(db, {
      dryRun: true, limit: 500, sourceLoader, nowSec: timestamp + DAY,
    });

    expect(result).toMatchObject({
      limit: 500, selected: 101, recovered: 101, classifiedIrreducible: 0, deferredForRetry: 0,
    });
    expect(result.dispositions.every((entry) => entry.disposition === "recover"
      && entry.price === 1 && entry.priceSource === "repair:supply-history-event-day")).toBe(true);
    expect(sourceLoader.loadCoinGecko).not.toHaveBeenCalled();
    expect(sourceLoader.loadDefiLlama).not.toHaveBeenCalled();
  });

  it("records a retry-irreducible attempt clock, run id, bookmark and reason on the re-opened row", async () => {
    const db = makeSqliteD1();
    const eventTimestamp = 1_800_000_000;
    const priorAttemptAt = eventTimestamp - 5 * DAY;
    insertEvent(db, { id: "irreducible-head", stablecoinId: "usdt-tether", timestamp: eventTimestamp });
    insertEvent(db, { id: "irreducible-next", stablecoinId: "usdt-tether", timestamp: eventTimestamp + 60 });
    for (const [id, attemptedAt] of [["irreducible-head", priorAttemptAt], ["irreducible-next", priorAttemptAt + 60]] as const) {
      db.sqlite.prepare(`UPDATE mint_burn_events
        SET price_repair_status = 'irreducible',
            price_repair_reason = 'no-valid-event-day-price:repair:coingecko-market-chart-event-day',
            price_repair_attempted_at = ?, price_repair_run_id = 'prior-run', price_repair_bookmark = 'prior-bookmark'
        WHERE id = ?`).run(attemptedAt, id);
    }
    const transientlyUnavailableLoader: HistoricalMintPriceSourceLoader = {
      loadCoinGecko: async ({ startSec, endSec }) => ({
        source: "repair:coingecko-market-chart-event-day:usdt",
        status: "unavailable", points: [], detail: `http-503:${startSec}:${endSec}`,
      }),
      loadDefiLlama: async ({ source }) => ({ source, status: "unavailable", points: [], detail: "http-503" }),
    };

    const retry = await repairHistoricalMintBurnPrices(db, {
      dryRun: false, limit: 1, retryIrreducible: true,
      operatorRunId: "retry-run", timeTravelBookmark: "retry-bookmark",
      sourceLoader: transientlyUnavailableLoader, nowSec: eventTimestamp + DAY,
    });

    expect(retry.dispositions[0]).toMatchObject({ eventId: "irreducible-head", disposition: "retry" });
    expect(db.sqlite.prepare(`SELECT amount_usd, price_used, price_repair_status, price_repair_attempted_at,
        price_repair_run_id, price_repair_bookmark, price_repair_reason
      FROM mint_burn_events WHERE id = 'irreducible-head'`).get()).toMatchObject({
      amount_usd: null,
      price_used: null,
      price_repair_attempted_at: eventTimestamp + DAY,
      price_repair_run_id: "retry-run",
      price_repair_bookmark: "retry-bookmark",
      price_repair_reason: expect.stringContaining("event-day-source-temporarily-unavailable"),
    });
    const next = await repairHistoricalMintBurnPrices(db, {
      dryRun: false, limit: 1, retryIrreducible: true,
      operatorRunId: "retry-run-2", timeTravelBookmark: "retry-bookmark-2",
      sourceLoader: transientlyUnavailableLoader, nowSec: eventTimestamp + DAY + 60,
    });
    expect(next.dispositions[0]?.eventId).toBe("irreducible-next");
  });

  it("distinguishes absent prices (empty/irreducible) from non-array prices (unavailable/retry) in production loader", async () => {
    const origFetch = globalThis.fetch;
    const meta = TRACKED_META_BY_ID.get("usdt-tether")!;
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    try {
      fetchMock
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json({ coins: { "coingecko:tether": {} } }))
        .mockResolvedValueOnce(Response.json({ prices: "bad" }))
        .mockResolvedValueOnce(Response.json({ coins: { "coingecko:tether": { prices: "bad" } } }));

      const cgEmpty = await productionHistoricalMintPriceSourceLoader.loadCoinGecko({ meta, startSec: 1_800_000_000, endSec: 1_800_086_400, coingeckoApiKey: null });
      const dlEmpty = await productionHistoricalMintPriceSourceLoader.loadDefiLlama({ coinId: "coingecko:tether", source: "dl", startSec: 1_800_000_000, endSec: 1_800_086_400 });
      const cgBad = await productionHistoricalMintPriceSourceLoader.loadCoinGecko({ meta, startSec: 1_800_000_000, endSec: 1_800_086_400, coingeckoApiKey: null });
      const dlBad = await productionHistoricalMintPriceSourceLoader.loadDefiLlama({ coinId: "coingecko:tether", source: "dl", startSec: 1_800_000_000, endSec: 1_800_086_400 });

      expect(cgEmpty.status).toBe("empty");
      expect(dlEmpty.status).toBe("empty");
      expect(cgBad).toMatchObject({ status: "unavailable", detail: "invalid-payload" });
      expect(dlBad).toMatchObject({ status: "unavailable", detail: expect.stringContaining("invalid-payload") });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
