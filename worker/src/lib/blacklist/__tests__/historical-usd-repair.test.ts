import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  BLACKLIST_DERIVED_GENERATION_KEY,
  BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
} from "../../blacklist-cache-keys";
import { captureBlacklistSummaryFence } from "../../blacklist-cache-invalidation";
import { createBlacklistRunBudget } from "../run-budget";
import {
  backfillBlacklistHistoricalUsdFromD1,
  repairHistoricalBlacklistUsdPrices,
} from "../historical-usd-repair";
import {
  loadEventTimePriceContextBatch,
  resolveEventTimePrice,
} from "../../event-time-price";

const sqliteFixtures = createLatestSchemaFixtureTracker();
const DAY_SEC = 86_400;

function seedEvent(
  db: D1Database,
  row: {
    id: string;
    stablecoin: string;
    chainId?: string;
    amountNative: number;
    amountUsd?: number | null;
    timestamp: number;
    suppressionReason?: string | null;
  },
) {
  return db
    .prepare(
      `INSERT INTO blacklist_events (
         id, stablecoin, chain_id, chain_name, event_type, address,
         amount_native, amount_usd_at_event, amount_source, amount_status,
         tx_hash, block_number, timestamp, explorer_tx_url, explorer_address_url,
         methodology_version, suppression_reason
       ) VALUES (?, ?, ?, ?, 'blacklist', '0x1111111111111111111111111111111111111111', ?, ?, 'historical_balance', 'resolved', ?, 100, ?, 'https://etherscan.io/tx/0x1', 'https://etherscan.io/address/0x1', '3.8', ?)`,
    )
    .bind(
      row.id,
      row.stablecoin,
      row.chainId ?? "ethereum",
      row.chainId === "base" ? "Base" : "Ethereum",
      row.amountNative,
      row.amountUsd ?? null,
      `0x${row.id.replace(/[^a-f0-9]/gi, "").padEnd(64, "a").slice(0, 64)}`,
      row.timestamp,
      row.suppressionReason ?? null,
    )
    .run();
}

describe("blacklist historical event-time USD valuation", () => {
  afterEach(() => {
    sqliteFixtures.closeAll();
  });

  it("values gold, EUR, and NAV rows inside ±86,400s and rejects stale/future/non-observed quotes fail-closed", async () => {
    const { db } = sqliteFixtures.open();
    const nowSec = Math.floor(Date.now() / 1000);
    const eventTs = nowSec - 10 * DAY_SEC;
    const eventDay = Math.floor(eventTs / DAY_SEC) * DAY_SEC;

    await seedEvent(db, { id: "paxg-ok", stablecoin: "PAXG", amountNative: 2.5, timestamp: eventTs });
    await seedEvent(db, { id: "eurc-ok", stablecoin: "EURC", amountNative: 1000, timestamp: eventTs });
    await seedEvent(db, { id: "susde-ok", stablecoin: "SUSDE", amountNative: 500, timestamp: eventTs });
    await seedEvent(db, { id: "paxg-stale", stablecoin: "PAXG", amountNative: 1, timestamp: eventTs - 3 * DAY_SEC });
    await seedEvent(db, { id: "eurc-future", stablecoin: "EURC", amountNative: 100, timestamp: nowSec + 3600 });

    // Valid supply_history observations within ±86,400s
    await db.prepare(
      `INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at) VALUES
       ('paxg-paxos', ?, 1000000, 2650, ?),
       ('eurc-circle', ?, 1000000, 1.08, ?),
       ('susde-ethena', ?, 1000000, 1.15, ?),
       ('eurc-circle', ?, 1000000, 1.09, ?)`,
    ).bind(
      eventDay, eventTs - 3600,
      eventDay, eventTs + DAY_SEC, // exact +86,400s inclusive boundary
      eventDay, eventTs,
      eventDay + 12 * DAY_SEC, nowSec + 7200, // future clock -> must be rejected
    ).run();

    // Seed derived cache + coverage progress to verify single fenced rotation
    await db.prepare(
      `INSERT INTO cache (key, value, updated_at) VALUES
       (?, '{"token":"initial"}', ?),
       (?, '{"generation":"initial","rosterFingerprint":"fp","spans":{}}', ?),
       (?, '{"summary":true}', ?)`,
    ).bind(
      BLACKLIST_DERIVED_GENERATION_KEY, nowSec,
      BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY, nowSec,
      BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, nowSec,
    ).run();

    const fence = await captureBlacklistSummaryFence(db);
    const budget = createBlacklistRunBudget({ subrequestLimit: 50, runtimeBudgetMs: 60_000, minimumConfigWindowMs: 0 });
    const firstRun = await backfillBlacklistHistoricalUsdFromD1(db, budget, undefined, fence);

    expect(firstRun).toEqual({ scanned: 5, updated: 3, unpriced: 2, runtimeBudgetReached: false });
    expect(budget.subrequestBudget.count).toBe(0);
    expect(fence.generation).not.toBe('{"token":"initial"}');

    const rows = (await db.prepare("SELECT id, amount_usd_at_event FROM blacklist_events ORDER BY id ASC")
      .all<{ id: string; amount_usd_at_event: number | null }>()).results ?? [];
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.amount_usd_at_event]));
    expect(byId["paxg-ok"]).toBeCloseTo(6625, 6);
    expect(byId["eurc-ok"]).toBeCloseTo(1080, 6);
    expect(byId["susde-ok"]).toBeCloseTo(575, 6);
    expect(byId["paxg-stale"]).toBeNull();
    expect(byId["eurc-future"]).toBeNull();

    // Second run has only unpriced rows: MUST NOT rotate derived generation or delete coverage progress.
    await db.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, 'keep-progress', ?)")
      .bind(BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY, nowSec).run();
    const genBeforeSecond = fence.generation;
    const secondRun = await backfillBlacklistHistoricalUsdFromD1(db, budget, undefined, fence);
    expect(secondRun).toEqual({ scanned: 2, updated: 0, unpriced: 2, runtimeBudgetReached: false });
    expect(fence.generation).toBe(genBeforeSecond);
    const progressRow = await db.prepare("SELECT value FROM cache WHERE key = ?")
      .bind(BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY).first<{ value: string }>();
    expect(progressRow?.value).toBe("keep-progress");
  });

  it("enforces CAS guards and rejects stale current price_cache fallback", async () => {
    const { db } = sqliteFixtures.open();
    const nowSec = Math.floor(Date.now() / 1000);
    const oldEventTs = nowSec - 30 * DAY_SEC;

    await seedEvent(db, { id: "xaut-old", stablecoin: "XAUT", amountNative: 10, timestamp: oldEventTs });
    await seedEvent(db, { id: "xaut-suppressed", stablecoin: "XAUT", amountNative: 5, timestamp: nowSec - 100, suppressionReason: "circle_mirror_zero_balance" });
    await db.prepare(
      `INSERT INTO price_cache (asset_id, price, updated_at, observed_at, observed_at_mode, source) VALUES
       ('xaut-tether', 2700, ?, ?, 'upstream', 'coingecko')`,
    ).bind(nowSec, nowSec - 60).run();

    // Current price_cache is 30d away from oldEventTs -> fail-closed null
    const ctx = await loadEventTimePriceContextBatch(db, ["xaut-tether"], undefined, oldEventTs);
    expect(resolveEventTimePrice("xaut-tether", oldEventTs, ctx)).toBeNull();

    // Suppressed row is skipped; old row stays null
    const budget = createBlacklistRunBudget({ subrequestLimit: 10, runtimeBudgetMs: 60_000, minimumConfigWindowMs: 0 });
    const res = await backfillBlacklistHistoricalUsdFromD1(db, budget);
    expect(res.updated).toBe(0);

    // Offline/admin chart backfill: dry-run default does not mutate DB, apply writes CAS-guarded USD
    const loadCoinGecko = vi.fn(async () => ({
      source: "repair:coingecko-market-chart-event-day:tether-gold",
      status: "available" as const,
      points: [{ timestamp: oldEventTs + 120, price: 2510 }],
    }));
    const loadDefiLlama = vi.fn(async () => ({ source: "dl", status: "empty" as const, points: [] }));

    const dry = await repairHistoricalBlacklistUsdPrices(db, {
      stablecoin: "XAUT",
      sourceLoader: { loadCoinGecko, loadDefiLlama },
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.recovered).toBe(1);
    expect(dry.updated).toBe(0);
    expect(
      (await db.prepare("SELECT amount_usd_at_event FROM blacklist_events WHERE id = 'xaut-old'").first<{ amount_usd_at_event: number | null }>())?.amount_usd_at_event,
    ).toBeNull();

    const applied = await repairHistoricalBlacklistUsdPrices(db, {
      dryRun: false,
      stablecoin: "XAUT",
      sourceLoader: { loadCoinGecko, loadDefiLlama },
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.updated).toBe(1);
    expect(
      (await db.prepare("SELECT amount_usd_at_event FROM blacklist_events WHERE id = 'xaut-old'").first<{ amount_usd_at_event: number | null }>())?.amount_usd_at_event,
    ).toBeCloseTo(25_100, 6);
  });
});
