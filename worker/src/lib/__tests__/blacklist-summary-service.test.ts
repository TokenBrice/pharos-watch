import { makeExecutionContext } from "../../test-helpers/__shared/worker-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baselineCreateStatement, createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import type { BlacklistSummaryResponse } from "@shared/types/blacklist";
import {
  BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC,
  handleBlacklistSummary as handleSummary,
  materializeBlacklistSummarySnapshot as buildSnapshot,
} from "../blacklist-summary-service";
import { loadBlacklistCurrentBalanceMap, upsertBlacklistCurrentBalance } from "../blacklist-current-balances";
import { CONTRACT_CONFIGS, getBlacklistConfigsForSymbolAndChain } from "../blacklist-contracts";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { captureBlacklistSummaryFence, invalidateBlacklistDerivedCaches } from "../blacklist-cache-invalidation";
import {
  BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY as SUMMARY_KEY,
  getBlacklistDerivedCacheKeys,
  getBlacklistGapMetricsCacheKey,
} from "../blacklist-cache-keys";
import {
  createPacedBlacklistStatementRunner,
  materializeBlacklistGapMetrics,
  BLACKLIST_GAP_METRICS_PRODUCER_SNAPSHOT_TTL_SEC,
  queryBlacklistGapMetrics,
} from "../blacklist-gaps";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { BLACKLIST_PROOF_CATCHUP_WINDOW_SEC, BLACKLIST_RECENT_WINDOW_SEC, getBlacklistGapStatus } from "@shared/lib/status-thresholds";
import { makeBlacklistReconciliationStatusRow } from "../../test-helpers/__shared/fixtures";
import { loadBlacklistReconciliationStatus } from "../blacklist-reconciliation-status";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { blacklistCanonicalEventCountSql, blacklistCanonicalEventFilterSql, blacklistEventIdentitySql } from "@shared/lib/blacklist-event-order";
import { insertBlacklistRows } from "../../cron/blacklist/persistence";
import { makePendingBlacklistRow } from "../../cron/blacklist/__tests__/balance.test-support";

const sqliteFixtures = createLatestSchemaFixtureTracker();

function insertRow(sqlite: DatabaseSync, table: string, values: Record<string, SQLInputValue>) {
  const columns = Object.keys(values);
  sqlite.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...Object.values(values));
}

/** Insert one blacklist_events row; omitted required columns take inert USDC/Ethereum defaults. */
const insertEvent = (sqlite: DatabaseSync, row: { id: string } & Record<string, SQLInputValue>) => insertRow(sqlite, "blacklist_events", {
  stablecoin: "USDC", chain_id: "ethereum", chain_name: "Ethereum", event_type: "blacklist", address: "0xabc",
  tx_hash: row.id, block_number: 1, explorer_tx_url: "", explorer_address_url: "", ...row,
});

/** A sync-blacklist cron row whose metadata claims fresh output at `now`. */
const insertCronRun = (sqlite: DatabaseSync, now: number, status: string) => insertRow(sqlite, "cron_runs", {
  job: "sync-blacklist", started_at: now, duration_ms: 100, status, metadata: JSON.stringify({ outputPublishedAt: now }),
});

const cacheRow = (sqlite: DatabaseSync, key: string) => sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key);

function pauseSummaryWrite(db: D1Database) {
  let resume!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const paused = new Promise<void>((resolve) => { reached = resolve; });
  const prepare = db.prepare.bind(db);
  const batch = db.batch.bind(db);
  const writes = new WeakSet<D1PreparedStatement>();
  let used = false;
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.includes("blacklist-summary-snapshot-write")) {
      const bind = statement.bind.bind(statement);
      statement.bind = (...args: unknown[]) => {
        const bound = bind(...args);
        writes.add(bound);
        return bound;
      };
    }
    return statement;
  };
  db.batch = async <T>(statements: D1PreparedStatement[]) => {
    if (!used && statements.some((statement) => writes.has(statement))) {
      used = true;
      reached();
      await gate;
    }
    return batch<T>(statements);
  };
  return { paused, resume };
}

describe("blacklist summary freeze aggregates", () => {
  afterEach(() => {
    vi.useRealTimers();
    sqliteFixtures.closeAll();
  });

  function setupFreezeRace(pinDatabaseClock = false) {
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    if (pinDatabaseClock) sqlite.function("unixepoch", () => now);
    const insert = (id: string, event_type: string, block_number: number, timestamp: number) =>
      insertEvent(sqlite, { id, event_type, tx_hash: `tx-${id}`, block_number, timestamp, amount_usd_at_event: 125 });
    insert("freeze", "blacklist", 1, now - 150);
    const release = () => insert("release", "unblacklist", 2, now - 20);
    const read = async () => (await handleSummary(db)).json() as Promise<BlacklistSummaryResponse>;
    return { sqlite, db, now, release, read };
  }

  it("rebuilds after an equal-clock rollback unfreeze and only retires v5 on a winning v6 write", async () => {
    const { sqlite, db, now, release, read } = setupFreezeRace();
    const legacyWrite = sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    const readLegacy = () => cacheRow(sqlite, BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY);
    legacyWrite.run(BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY, "old-freeze-summary", now);
    expect(await buildSnapshot(db, now, now)).toEqual({ written: true });
    expect(readLegacy()).toBeUndefined();
    const frozen = await read();
    expect(frozen.stats).toMatchObject({ activeAddressCount: 1, activeFrozenTotal: 125 });

    const gate = pauseSummaryWrite(db);
    const superseded = buildSnapshot(db, now, now);
    await gate.paused;
    release();
    legacyWrite.run(BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY, "new-release-summary", now);
    gate.resume();
    expect(await superseded).toEqual({ written: false, reason: "superseded" });
    expect(readLegacy()).toEqual({ value: "new-release-summary" });
    const released = await read();
    expect(released).toMatchObject({ totalEvents: 2, stats: { activeAddressCount: 0, activeFrozenTotal: 0 } });
    expect(readLegacy()).toBeUndefined();
  });

  it("publishes config lag after its own repair invalidates a v5 snapshot", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    await buildSnapshot(db, now - 1, now - 1);
    sqlite.prepare("UPDATE cache SET key = ?, value = json_remove(json_set(value, '$.version', 5), '$.generation') WHERE key = ?")
      .run(BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY, SUMMARY_KEY);
    const fence = await captureBlacklistSummaryFence(db);
    await invalidateBlacklistDerivedCaches(db, fence);
    const [config] = getBlacklistConfigsForSymbolAndChain("USDT", "ethereum");
    const behind = { configKey: config.configKey, symbol: "USDT" as const, chainName: "Ethereum", lastSucceededAt: now - 6 * 3600 };
    expect(await buildSnapshot(db, now, behind.lastSucceededAt, [behind], fence)).toEqual({ written: true });
    expect(await (await handleSummary(db)).json()).toMatchObject({ refresh: { observedAt: now, behindConfigs: [behind] } });
  });

  it("rejects a paused cron write after a same-second request rebuild retires v5", async () => {
    const { sqlite, db, now, release, read } = setupFreezeRace(true);
    const gate = pauseSummaryWrite(db);
    const delayed = buildSnapshot(db, now, now);
    await gate.paused;
    release();
    sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY, "release-summary", now);
    const rebuilt = await read();
    gate.resume();
    expect(rebuilt).toMatchObject({ totalEvents: 2, stats: { activeAddressCount: 0, activeFrozenTotal: 0 } });
    expect(sqlite.prepare("SELECT 1 FROM cache WHERE key = ?").get(BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY)).toBeUndefined();
    expect(await delayed).toEqual({ written: false, reason: "superseded" });
    expect(await read()).toEqual(rebuilt);
  });

  it.each([
    ["ethereum", 125], ["ethereum", 0], ["tron", 125], ["tron", 0],
  ] as const)("retains last-success %s amount %s through a failed ledger refresh", async (chainId, amount) => {
    const { sqlite, db } = sqliteFixtures.open();
    const [config] = getBlacklistConfigsForSymbolAndChain("USDT", chainId);
    const now = 2_000_000_000;
    const observedAt = now - 100_000;
    const address = "0x1111111111111111111111111111111111111111";
    const event = {
      stablecoin: "USDT", chain_id: chainId, chain_name: config.chain.chainName, address,
      config_key: config.configKey, contract_address: config.contractAddress,
    };
    insertEvent(sqlite, { ...event, id: "active", tx_hash: "tx-active", timestamp: observedAt - 1, amount_usd_at_event: 999 });
    const snapshot = {
      stablecoin: "USDT" as const, chainId, address, configKey: config.configKey,
      contractAddress: config.contractAddress, amountNative: amount, amountUsd: amount,
      source: "current_balance", status: "resolved" as const, observedAt,
      lastSuccessfulObservedAt: observedAt, attemptCount: 1, lastAttemptedAt: observedAt,
      lastErrorClass: null, consecutiveFailures: 0,
    };
    await upsertBlacklistCurrentBalance(db, snapshot);
    await upsertBlacklistCurrentBalance(db, {
      ...snapshot, amountNative: null, amountUsd: null, status: "provider_failed",
      observedAt: now, lastAttemptedAt: now, lastErrorClass: "provider_timeout",
    });
    await buildSnapshot(db, now, now);
    const summary = await (await handleSummary(db)).json() as BlacklistSummaryResponse;
    expect(summary.stats).toMatchObject({
      activeFrozenTotal: amount, activeAmountGapCount: 0, activeAddressCount: 1,
      trackedFrozenTotal: amount, trackedAmountGapCount: 0,
    });
    expect(summary.freezeLedgerMeta).toMatchObject({
      providerFailedCount: 1, oldestObservedAt: observedAt, newestObservedAt: observedAt,
      lastErrorClassDistribution: { provider_timeout: 1 }, freshnessDistribution: { stale: 1 },
    });
    expect([...await loadBlacklistCurrentBalanceMap(db)].map(([, row]) => row)).toMatchObject([{
      amountNative: amount, amountUsd: amount, observedAt, lastSuccessfulObservedAt: observedAt,
      status: "provider_failed", lastAttemptedAt: now, consecutiveFailures: 1,
    }]);
    insertEvent(sqlite, { ...event, id: "released", event_type: "unblacklist", tx_hash: "tx-release", block_number: 2, timestamp: now - 1 });
    await buildSnapshot(db, now + 1, now);
    const released = await (await handleSummary(db)).json() as BlacklistSummaryResponse;
    expect(released.stats).toMatchObject({ activeAddressCount: 0, activeFrozenTotal: 0, trackedFrozenTotal: amount,
      frozenAddresses: 0, trackedAddressCount: 1, perCoinFrozenAddressCount: { USDT: 0 } });
  });

  it("serves observed events with missing coverage freshness even when cron history has fresh output", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    insertCronRun(sqlite, now, "ok");
    insertEvent(sqlite, { id: "fresh-event", tx_hash: "0xtx", timestamp: now });

    await buildSnapshot(db, now, null);
    const response = await handleSummary(db);
    const summary = await response.json() as BlacklistSummaryResponse;
    expect(summary.totalEvents).toBe(1);
    expect(summary.coverage?.supported.find((c) => c.stablecoinId === "usdf-falcon")?.eventTypes).toEqual(["blacklist", "unblacklist"]);
    expect(response.headers.get("X-Data-Updated-At")).toBe("unknown");
    expect(response.headers.get("X-Data-Age")).toBe("unavailable");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("rebuilds a cached pre-pilot chart from the current balances", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    sqlite.prepare("INSERT INTO blacklist_current_balances (id, stablecoin, chain_id, address, amount_native, amount_usd, source, status, observed_at) VALUES ('b1', 'USDC', 'ethereum', '0xabc', 100, 100, 'current_balance', 'resolved', ?)").run(now);
    await buildSnapshot(db, now, now);
    sqlite.prepare("UPDATE cache SET value = json_remove(value, '$.payload.chart[0].USDF', '$.payload.chart[0].USDGO', '$.payload.chart[0].USD0', '$.payload.chart[0].SUSDE', '$.payload.chart[0].GDLR', '$.payload.chart[0].SDLR', '$.payload.chart[0].STT') WHERE key = ?").run(SUMMARY_KEY);
    sqlite.prepare("UPDATE blacklist_current_balances SET amount_usd = 250, amount_native = 250").run();
    const res = await handleSummary(db);
    expect(res.status).toBe(200);
    expect(((await res.json()) as BlacklistSummaryResponse).chart[0]).toMatchObject({ USDC: 250, USDF: 0, total: 250 });
  });

  it("derives cold-request coverage freshness from the oldest config success, not cron output", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const oldestSuccessAt = now - 3 * 86400;
    insertCronRun(sqlite, now, "degraded");
    const insertState = sqlite.prepare("INSERT OR REPLACE INTO blacklist_sync_state (config_key, last_succeeded_at) VALUES (?, ?)");
    let eligibleConfigs = 0;
    for (const config of CONTRACT_CONFIGS) {
      if (!WORKER_ACTIVE_IDS.has(config.stablecoinId)) continue;
      insertState.run(config.configKey, oldestSuccessAt);
      eligibleConfigs++;
    }
    expect(eligibleConfigs).toBeGreaterThan(0);
    insertEvent(sqlite, { id: "fresh-event", tx_hash: "0xtx", timestamp: now });
    const response = await handleSummary(db);
    const summary = await response.json() as BlacklistSummaryResponse;
    expect(summary.totalEvents).toBe(1);
    expect(response.headers.get("X-Data-Updated-At")).toBe(String(oldestSuccessAt));
    expect(Number(response.headers.get("X-Data-Age"))).toBeGreaterThanOrEqual(3 * 86400);
    expect(response.headers.get("Warning")).toContain("110");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("does not count a failed first balance read as fresh ledger evidence", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = 2_000_000_000;
    insertRow(sqlite, "blacklist_current_balances", {
      id: "failed-first", stablecoin: "USDC", chain_id: "ethereum", address: "0xfailed", amount_native: null, amount_usd: null,
      source: "current_balance", status: "provider_failed", observed_at: now, last_successful_observed_at: null,
    });
    await buildSnapshot(db, now, now);
    const summary = await (await handleSummary(db)).json() as BlacklistSummaryResponse;
    expect(summary.freezeLedgerMeta).toMatchObject({
      totalRows: 1, providerFailedCount: 1, oldestObservedAt: null, newestObservedAt: null, oldestAgeSec: null, newestAgeSec: null,
      freshnessDistribution: { fresh: 0, degraded: 0, stale: 1 },
      currentFreshnessDistribution: { fresh: 0, degraded: 0, stale: 1 },
      statusDistribution: { provider_failed: 1 },
    });
  });

  it("sums every canonical gold cohort without including non-gold events", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = 2_000_000_000;
    for (const [symbol, count] of [["PAXG", 1], ["XAUT", 2], ["XAUM", 3], ["USDC", 4]] as const) {
      for (let index = 0; index < count; index++) {
        const id = `${symbol}-${index}`;
        insertEvent(sqlite, { id, stablecoin: symbol, address: id, timestamp: now - 10 });
      }
    }
    await buildSnapshot(db, now, now);
    const summary = await (await handleSummary(db)).json() as BlacklistSummaryResponse;
    expect(summary.stats.goldBlacklisted).toBe(6);
    expect(summary.stats.perCoinBlacklistCounts).toMatchObject({ PAXG: 1, XAUT: 2, XAUM: 3, USDC: 4 });
  });

  it.each([
    { name: "all unavailable", values: [null, null], total: null, known: 0, unavailable: 2 },
    { name: "partial known subtotal", values: [100, null], total: 100, known: 1, unavailable: 1 },
    { name: "fully priced", values: [100, 50], total: 150, known: 2, unavailable: 0 },
    { name: "observed zero", values: [0, 0], total: 0, known: 2, unavailable: 0 },
  ])("publishes $name valuations without inventing zero coverage", async ({ values, total, known, unavailable }) => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = 2_000_000_000;
    for (const [index, usd] of values.entries()) {
      const address = `address-${index}`;
      insertEvent(sqlite, {
        id: `destroy-${index}`, event_type: "destroy", address, tx_hash: `tx-${index}`, block_number: index + 1, timestamp: now - 10,
        amount_usd_at_event: usd, amount_status: usd == null ? "permanently_unavailable" : "resolved",
      });
      insertRow(sqlite, "blacklist_current_balances", {
        id: `ledger-${index}`, stablecoin: "USDC", chain_id: "ethereum", address, amount_native: usd, amount_usd: usd,
        source: "current_balance", status: "resolved", observed_at: now - 10,
      });
    }
    await buildSnapshot(db, now, now);
    const response = await handleSummary(db);
    const summary = await response.json() as BlacklistSummaryResponse;
    expect(summary.stats.destroyedTotal).toBe(total);
    expect(summary.stats.perCoinDestroyedTotal.USDC).toBe(total);
    expect(summary.stats.perCoinFrozenTotal.USDC).toBe(total);
    expect(summary.stats.recentFreezeAmount24hUsd).toBe(total);
    expect(summary.stats.recentFreezeAmount7dUsd).toBe(total);
    const coverage = { knownCount: known, unavailableCount: unavailable };
    expect(summary.stats.valuationCoverage).toMatchObject({
      destroyed: coverage, recent24h: coverage, recent7d: coverage,
      perCoinFrozen: { USDC: coverage }, perCoinDestroyed: { USDC: coverage },
    });
  });

  it("counts freeze-only windows beyond the 200-row page without including releases", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = 2_000_000_000;
    const insert = (id: string, event_type: string, suffix: string, block_number: number, timestamp: number, amount_usd_at_event: number, suppression_reason: string | null = null) =>
      insertEvent(sqlite, { id, event_type, address: `0x${suffix}`, tx_hash: `0xtx${suffix}`, block_number, timestamp, amount_usd_at_event, suppression_reason });
    for (let index = 0; index < 201; index += 1) {
      insert(`freeze-${index}`, index % 2 === 0 ? "blacklist" : "destroy", String(index), index + 1, now - index - 10, index + 1);
    }
    insert("release", "unblacklist", "release", 500, now - 1, 50_000);
    insert("freeze-7d", "blacklist", "7d", 501, now - 2 * 86400, 700);
    insert("suppressed", "blacklist", "suppressed", 502, now - 2, 90_000, "duplicate");

    const cappedRows = sqlite.prepare(`SELECT event_type FROM blacklist_events
      WHERE suppression_reason IS NULL ORDER BY timestamp DESC LIMIT 200`).all() as Array<{ event_type: string }>;
    const cappedFreezeCount = cappedRows.filter(({ event_type }) => event_type === "blacklist" || event_type === "destroy").length;
    const direct = sqlite.prepare(`SELECT
      SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN 1 ELSE 0 END) AS count_24h,
      SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN 1 ELSE 0 END) AS count_7d,
      SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN COALESCE(amount_usd_at_event, 0) ELSE 0 END) AS amount_24h,
      SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN COALESCE(amount_usd_at_event, 0) ELSE 0 END) AS amount_7d,
      SUM(CASE WHEN timestamp >= ? THEN 1 ELSE 0 END) AS all_events_24h
      FROM blacklist_events
      WHERE suppression_reason IS NULL`).get(now - 86400, now - 7 * 86400, now - 86400, now - 7 * 86400, now - 86400) as
      Record<"count_24h" | "count_7d" | "amount_24h" | "amount_7d" | "all_events_24h", number>;
    expect(cappedFreezeCount).toBeLessThan(direct.count_24h);

    await buildSnapshot(db, now, now);
    const summary = await (await handleSummary(db)).json() as BlacklistSummaryResponse;
    expect(summary.stats.recentFreezeCount24h).toBe(direct.count_24h);
    expect(summary.stats.recentFreezeCount7d).toBe(direct.count_7d);
    expect(summary.stats.recentFreezeAmount24hUsd).toBe(direct.amount_24h);
    expect(summary.stats.recentFreezeAmount7dUsd).toBe(direct.amount_7d);
    expect(summary.stats.recentCount24h).toBe(direct.all_events_24h);
    expect(summary.stats.recentCount24h).toBe(summary.stats.recentFreezeCount24h + 1);
  });

  it("coalesces concurrent cold misses into one producer materialization", async () => {
    const { db } = sqliteFixtures.open();
    let aggregateBuilds = 0;
    const countedDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return (sql: string) => {
            if (sql.includes("blacklist-summary-public-aggregate")) aggregateBuilds++;
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const [first, second] = await Promise.all([handleSummary(countedDb), handleSummary(countedDb)]);
    expect(aggregateBuilds).toBe(1);
    expect(await first.json()).toEqual(await second.json());
  });

  it("lets cron replace request-only evidence, then rejects a paused request after cron publication", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const insert = (id: string) => insertEvent(sqlite, { id, address: id, timestamp: now });
    const raw = () => cacheRow(sqlite, SUMMARY_KEY)?.value;
    await handleSummary(db);
    insert("one");
    expect(await buildSnapshot(db, now, now)).toMatchObject({ written: true });
    expect(JSON.parse(String(raw())).payload.totalEvents).toBe(1);
    await invalidateBlacklistDerivedCaches(db);
    const gate = pauseSummaryWrite(db);
    const request = handleSummary(db);
    await gate.paused;
    insert("two");
    await buildSnapshot(db, now, now);
    const winner = raw();
    gate.resume();
    expect((await (await request).json() as BlacklistSummaryResponse).totalEvents).toBe(2);
    expect(raw()).toBe(winner);
  });

  it.each(["takeover", "expiry", "invalidation"])("rejects a paused request after %s", async (race) => {
    const { sqlite, db } = sqliteFixtures.open();
    let clock = Math.floor(Date.now() / 1000);
    sqlite.function("unixepoch", () => clock);
    const gate = pauseSummaryWrite(db);
    const pending = handleSummary(db);
    await gate.paused;
    const claimKey = "blacklist-summary:request-materialization-claim";
    let successor: { gate: ReturnType<typeof pauseSummaryWrite>; pending: Promise<Response> } | undefined;
    if (race === "invalidation") await invalidateBlacklistDerivedCaches(db);
    else if (race === "expiry") clock += BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC;
    else sqlite.prepare(`UPDATE cache SET value = json_set(value, '$.claimedAt', unixepoch() - ?),
      updated_at = unixepoch() - ? WHERE key = ?`).run(BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC, BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC, claimKey);
    if (race === "takeover") {
      const gate = pauseSummaryWrite(db);
      successor = { gate, pending: handleSummary(db) };
      await gate.paused;
    }
    const winner = cacheRow(sqlite, SUMMARY_KEY);
    const claim = cacheRow(sqlite, claimKey);
    gate.resume();
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "blacklist-summary-superseded" });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("5");
    if (race === "takeover") expect(cacheRow(sqlite, claimKey)).toEqual(claim);
    expect(cacheRow(sqlite, SUMMARY_KEY)).toEqual(winner);
    successor?.gate.resume();
    if (successor) expect((await successor.pending).status).toBe(200);
  });

  it.each(["producer", "request"])("ignores a delayed pre-invalidation %s gap upsert", async (kind) => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    insertEvent(sqlite, { id: "gap", address: "a", tx_hash: "t", timestamp: now, amount_status: "recoverable_pending" });
    await materializeBlacklistGapMetrics(db, now);
    const old = sqlite.prepare("SELECT key, value, updated_at FROM cache WHERE key LIKE '%gap-metrics%full'").get()!;
    await invalidateBlacklistDerivedCaches(db);
    sqlite.exec("UPDATE blacklist_events SET amount_status = 'resolved', amount_usd_at_event = 1");
    // Complete the old writer after invalidation, using the actual cache format.
    const key = kind === "producer" ? String(old.key) : String(old.key).replace(":producer:", ":");
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(key, old.value, old.updated_at);
    const summary = await (await handleSummary(db)).json() as BlacklistSummaryResponse;
    expect(summary.stats.recoverableGapCount).toBe(0);
  });

  it("atomically invalidates derived rows except a newer v6 summary and waits out D1 resource overload", async () => {
    vi.useFakeTimers();
    const { sqlite } = sqliteFixtures.open();
    const keys = getBlacklistDerivedCacheKeys();
    for (const key of keys) sqlite.prepare("INSERT INTO cache VALUES (?, '{}', ?)").run(key, Number(key === SUMMARY_KEY));
    const started = Date.now();
    const db = createSqliteD1(sqlite, { onRun: (sql) => {
      if (sql.includes("DELETE FROM cache") && Date.now() - started < 10_000) {
        throw new Error("D1 DB is overloaded: consumed within a 10 second window");
      }
    } });
    const pending = invalidateBlacklistDerivedCaches(db);
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ attempted: keys.length - 1, deleted: keys.length - 1, failed: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM cache").get()).toEqual({ n: 2 });
    expect(cacheRow(sqlite, SUMMARY_KEY)).toEqual({ value: "{}" });
    const generation = sqlite.prepare("SELECT value FROM cache WHERE key = 'blacklist:derived-generation'").get();
    expect(generation?.value).toEqual(expect.any(String));
  });

  it("rolls all cache deletions back when generation rotation fails", async () => {
    const { sqlite } = sqliteFixtures.open();
    const keys = getBlacklistDerivedCacheKeys();
    for (const key of keys) sqlite.prepare("INSERT INTO cache VALUES (?, '{}', 0)").run(key);
    const db = createSqliteD1(sqlite, { onRun: (sql) => {
      if (sql.includes("blacklist-derived-generation-rotate")) throw new Error("rotation failed");
    } });
    expect(await invalidateBlacklistDerivedCaches(db)).toEqual({ attempted: keys.length - 1, deleted: 0, failed: keys.length - 1 });
    expect(sqlite.prepare("SELECT key FROM cache ORDER BY key").all().map((row) => row.key)).toEqual(keys.sort());
  });

  it.each([false, true])("retains own lost-ack proof without ABA (foreign=%s)", async (foreign) => {
    vi.useFakeTimers();
    const { sqlite, db } = sqliteFixtures.open();
    const other = createSqliteD1(sqlite);
    const fence = { generation: null as string | null, summaryValue: "captured-summary", rollbackValue: null, rollbackUpdatedAt: null };
    sqlite.prepare("INSERT INTO cache VALUES (?, ?, 0)").run(SUMMARY_KEY, "retained-summary");
    const current = () => sqlite.prepare("SELECT value FROM cache WHERE key = 'blacklist:derived-generation'").get()?.value;
    const batch = db.batch.bind(db);
    let escaped: unknown;
    let request: { gate: ReturnType<typeof pauseSummaryWrite>; pending: Promise<Response> } | undefined;
    db.batch = async <T>(statements: D1PreparedStatement[]) => {
      const result = await batch<T>(statements);
      if (escaped === undefined) {
        escaped = current();
        request = { gate: pauseSummaryWrite(other), pending: handleSummary(other) };
        await request.gate.paused;
        if (foreign) await invalidateBlacklistDerivedCaches(other);
        throw new Error("Network connection lost");
      }
      return result;
    };
    const pending = invalidateBlacklistDerivedCaches(db, fence);
    await vi.runAllTimersAsync();
    expect((await pending).failed).toBe(0);
    expect(current()).not.toBe(escaped);
    expect(fence.generation).toBe(foreign ? null : current());
    expect(fence.summaryValue).toBe(foreign ? "captured-summary" : "retained-summary");
    request!.gate.resume();
    expect((await request!.pending).status).toBe(503);
    await invalidateBlacklistDerivedCaches(db, fence);
    expect(fence.generation).toBe(foreign ? null : current());
  });

  it.each(["fence-capture", "blacklist-gap-aggregate", "snapshot-write"])("retries producer %s across a D1 resource window", async (stage) => {
    vi.useFakeTimers();
    const { sqlite } = sqliteFixtures.open();
    const started = Date.now();
    const check = () => {
      if (Date.now() - started < 10_000) throw new Error("D1 DB is overloaded: consumed within a 10 second window");
    };
    const db = createSqliteD1(sqlite, { onRun(sql) { if (sql.includes(stage)) check(); } });
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
        get(target, key) {
          if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
          if (key === "first") return async () => { check(); return target.first(); };
          if (key === "run") return async () => { check(); return target.run(); };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return stage !== "snapshot-write" && sql.includes(stage) ? wrap(prepare(sql)) : prepare(sql);
    };
    const pending = buildSnapshot(db).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ written: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
  });

  it("returns uncached 503 with Retry-After when concurrent waiters exhaust polling while a claim is active", async () => {
    vi.useFakeTimers();
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    expect(BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC).toBe(45);
    insertRow(sqlite, "cache", {
      key: "blacklist-summary:request-materialization-claim",
      value: JSON.stringify({ version: 1, bucket: 0, state: "claimed", generation: `0:${now}:active`, claimedAt: now }),
      updated_at: now,
    });
    const pending = handleSummary(db);
    await vi.runAllTimersAsync();
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "blacklist-summary-rebuilding" });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("5");
  });

  it.each(["generation", "post-wipe", "no-execCtx"] as const)("serves stale-while-rebuild only on a %s mismatch with waitUntil", async (kind) => {
    const { sqlite, db, now, release } = setupFreezeRace();
    await buildSnapshot(db, now, now);
    release();
    await invalidateBlacklistDerivedCaches(db);
    if (kind === "post-wipe") sqlite.prepare("UPDATE cache SET value = json_set(value, '$.postWipeValidThrough', ?) WHERE key = ?").run(now - 1, SUMMARY_KEY);
    const { ctx: execCtx, waits: pending } = makeExecutionContext();
    const ctx = kind === "no-execCtx" ? undefined : execCtx;
    const responses = await Promise.all([handleSummary(db, ctx), handleSummary(db, ctx)]);
    await Promise.all(pending);
    const stale = kind === "generation";
    for (const response of responses) {
      if (stale) expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ totalEvents: stale ? 1 : 2 });
    }
    // One coalesced background rebuild (its own claim build registers a second waitUntil).
    if (stale) expect(execCtx.waitUntil).toHaveBeenCalledTimes(2);
    expect(await (await handleSummary(db, ctx)).json()).toMatchObject({ totalEvents: 2 });
  });

  it("rejects a post-wipe snapshot whose expiry passes while its read is in flight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sqlite, db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000);
    await buildSnapshot(db, now, now);
    sqlite.prepare("UPDATE cache SET value = json_set(value, '$.postWipeValidThrough', ?, '$.payload.totalEvents', 999) WHERE key = ?")
      .run(now, SUMMARY_KEY);
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.includes("blacklist-summary-snapshot-read")) vi.setSystemTime((now + 1) * 1000);
      return prepare(sql);
    };
    expect(await (await handleSummary(db)).json()).toMatchObject({ totalEvents: 0 });
  });

  it("registers the winning request build and claim release on execCtx.waitUntil", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const gate = pauseSummaryWrite(db);
    const { ctx: execCtx, waits: waitUntilPromises } = makeExecutionContext();
    const pending = handleSummary(db, execCtx);
    await gate.paused;
    expect(execCtx.waitUntil).toHaveBeenCalledTimes(1);
    gate.resume();
    await Promise.all(waitUntilPromises);
    expect((await pending).status).toBe(200);
    const claimRow = cacheRow(sqlite, "blacklist-summary:request-materialization-claim") as { value: string };
    expect(JSON.parse(claimRow.value)).toMatchObject({ state: "failed" });
    expect((await handleSummary(db)).status).toBe(200);
  });
});

const fixtures = createLatestSchemaFixtureTracker();

const gapTables = [
  { match: "blacklist-gap-generation-capture", rows: [], first: null },
  {
    match: "blacklist-gap-aggregate",
    rows: [],
    first: { total: 100, missing: 4, missing_recent: 1, oldest_gap_age_sec: 86400, never_attempted: 2, repeated_failures: 1, unrecoverable: 3 },
  },
  {
    match: "blacklist-gap-status-distribution",
    rows: [
      { amount_status: "resolved", n: 93 }, { amount_status: "recoverable_pending", n: 4 }, { amount_status: "permanently_unavailable", n: 3 },
    ],
  },
  { match: "blacklist-gap-source-distribution", rows: [{ amount_source: "event", n: 93 }, { amount_source: "unavailable", n: 7 }] },
];
const coreMetrics = {
  totalEvents: 100, missingAmounts: 4, recentMissingAmounts: 1, recentWindowSec: 86_400, missingRatio: 0.04,
  classificationMissingAmounts: 4, classificationWatchCount: 1, unrecoverableMissingAmounts: 3, oldestRecoverableAgeSec: 86_400,
  neverAttemptedCount: 2, repeatedFailureCount: 1, statusDistribution: {}, sourceDistribution: {},
};
const producerMetrics = { ...coreMetrics, totalEvents: 20, missingAmounts: 2, missingRatio: 0.1,
  classificationMissingAmounts: 2, unrecoverableMissingAmounts: 0, oldestRecoverableAgeSec: 3600,
  neverAttemptedCount: 1, repeatedFailureCount: 0 };

describe("queryBlacklistGapMetrics", () => {
  afterEach(() => fixtures.closeAll());

  it.each(["classificationMissingAmounts", "classificationWatchCount"])("rejects cached metrics missing internal %s", async (field) => {
    const now = 1_800_000_000;
    const { sqlite, db } = fixtures.open();
    const metrics = await queryBlacklistGapMetrics(db, now, { includeDistributions: false });
    const cached: Record<string, unknown> = { ...metrics, missingAmounts: 5, missingRatio: 1 };
    delete cached[field];
    insertRow(sqlite, "cache", {
      key: getBlacklistGapMetricsCacheKey({ recentWindowSec: BLACKLIST_RECENT_WINDOW_SEC, includeDistributions: false }, "request"),
      value: JSON.stringify({ version: 3, recentWindowSec: BLACKLIST_RECENT_WINDOW_SEC, includeDistributions: false, metrics: cached }),
      updated_at: now,
    });
    expect(await queryBlacklistGapMetrics(db, now, { includeDistributions: false, cacheTtlSec: 300 })).toEqual(metrics);
  });

  it.each([
    ["queued EVM freeze", "ethereum", "blacklist", "recoverable_pending", BLACKLIST_RECENT_WINDOW_SEC + 1, 0, 1],
    ["recent queued EVM freeze", "ethereum", "blacklist", "recoverable_pending", 60, 0, 1],
    ["catch-up boundary", "ethereum", "blacklist", "recoverable_pending", BLACKLIST_PROOF_CATCHUP_WINDOW_SEC, 0, 1],
    ["expired EVM freeze", "ethereum", "blacklist", "recoverable_pending", BLACKLIST_PROOF_CATCHUP_WINDOW_SEC + 1, 1, 0],
    ["failed EVM freeze", "ethereum", "blacklist", "provider_failed", BLACKLIST_RECENT_WINDOW_SEC + 1, 1, 0],
    ["ambiguous EVM freeze", "ethereum", "blacklist", "ambiguous", 60, 1, 1],
    ["Tron freeze", "tron", "blacklist", "recoverable_pending", BLACKLIST_RECENT_WINDOW_SEC + 1, 1, 0],
    ["EVM destroy", "ethereum", "destroy", "recoverable_pending", BLACKLIST_RECENT_WINDOW_SEC + 1, 1, 0],
    ["recent Tron freeze", "tron", "blacklist", "recoverable_pending", 60, 1, 1],
    ["recent EVM destroy", "ethereum", "destroy", "recoverable_pending", 60, 1, 1],
    ["legacy re-review", "ethereum", "blacklist", "permanently_unavailable", 60, 0, 0],
  ] as const)("classifies %s while retaining raw gap counts", async (_name, chainId, eventType, status, age, missing, recent) => {
    const now = 1_800_000_000;
    const { sqlite, db } = fixtures.open();
    insertEvent(sqlite, {
      id: "event", stablecoin: "USDT", chain_id: chainId, chain_name: chainId, event_type: eventType,
      address: "address", tx_hash: "tx", timestamp: now - age, amount_status: status,
    });
    const metrics = await queryBlacklistGapMetrics(db, now, { includeDistributions: false });
    const rawMissing = status === "permanently_unavailable" ? 0 : 1;
    expect(metrics).toMatchObject({
      totalEvents: 1, missingAmounts: rawMissing, recentMissingAmounts: age <= BLACKLIST_RECENT_WINDOW_SEC ? rawMissing : 0,
      missingRatio: rawMissing, classificationMissingAmounts: missing, classificationWatchCount: recent,
    });
    expect(getBlacklistGapStatus({ missingRatio: metrics.classificationMissingAmounts })).toBe(missing ? "stale" : "healthy");
  });

  it("rejects an absent aggregate without writing fabricated metrics", async () => {
    const db = mockD1([
      { match: "blacklist-gap-metrics-cache-read", rows: [], first: null },
      { match: "blacklist-gap-aggregate", rows: [], first: null },
    ]);
    await expect(queryBlacklistGapMetrics(db, 1_700_000_000, { includeDistributions: false, cacheTtlSec: 300 })).rejects.toThrow("blacklist-gap-aggregate-missing");
    expect(db.getHistory().some((entry) => entry.sql.includes("INSERT"))).toBe(false);
  });

  it.each([true, false])("returns extended gap telemetry with distributions=%s and skips unrequested scans", async (includeDistributions) => {
    const db = mockD1(gapTables.slice(1));
    const result = await queryBlacklistGapMetrics(db, 1_700_000_000,
      includeDistributions ? 86_400 : { recentWindowSec: 86_400, includeDistributions });
    expect(result).toEqual({
      ...coreMetrics,
      statusDistribution: includeDistributions ? { resolved: 93, recoverable_pending: 4, permanently_unavailable: 3 } : {},
      sourceDistribution: includeDistributions ? { event: 93, unavailable: 7 } : {},
    });
    for (const scan of ["blacklist-gap-status-distribution", "blacklist-gap-source-distribution"]) {
      expect(db.getHistory().some((entry) => entry.sql.includes(scan))).toBe(includeDistributions);
    }
  });

  it.each([
    ["request", 60, coreMetrics], ["producer", 120, producerMetrics],
  ] as const)("serves fresh %s metrics without scans, preferring the producer", async (kind, age, metrics) => {
    const key = getBlacklistGapMetricsCacheKey({ recentWindowSec: 86_400, includeDistributions: false }, kind);
    const db = mockD1([{
      match: "blacklist-gap-metrics-cache-read",
      rows: [{ value: JSON.stringify({ version: 3, includeDistributions: false, recentWindowSec: 86_400, metrics }),
        updated_at: 1_700_000_000 - age }],
    }]);
    const result = await queryBlacklistGapMetrics(db, 1_700_000_000, {
      recentWindowSec: 86_400, includeDistributions: false, cacheTtlSec: 300,
      producerSnapshotTtlSec: kind === "producer" ? 43_200 : 0,
    });
    expect(result).toEqual({ ...metrics, oldestRecoverableAgeSec: metrics.oldestRecoverableAgeSec + age });
    expect(db.getHistory()).toHaveLength(1);
    expect(db.getHistory()[0]?.binds).toEqual([key]);
    expect(db.getHistory().some((entry) => entry.sql.includes("blacklist_events"))).toBe(false);
  });

  it.each([
    ["rejects an old materialization", 7 * 3600, undefined, 20],
    ["rejects an old materialization behind a recent coverage clock", 60, 7 * 3600, 20],
    ["accepts a recent materialization behind a lagging coverage clock", 7 * 86_400, 0, 999],
  ])("%s", async (_case, coverageAge, materializedAge, expected) => {
    const now = 1_800_000_000;
    const { sqlite, db } = fixtures.open();
    const options = { recentWindowSec: 86_400, includeDistributions: false };
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    for (const [kind, totalEvents, age] of [["producer", 999, coverageAge], ["request", 20, 60]] as const) {
      insert.run(getBlacklistGapMetricsCacheKey(options, kind), JSON.stringify({ version: 3, ...options,
        ...(kind === "producer" && materializedAge != null ? { materializedAt: now - materializedAge } : {}),
        metrics: { ...producerMetrics, totalEvents } }), now - age);
    }

    const result = await queryBlacklistGapMetrics(db, now, {
      ...options, producerSnapshotTtlSec: BLACKLIST_GAP_METRICS_PRODUCER_SNAPSHOT_TTL_SEC, cacheTtlSec: 300,
    });
    expect(result.totalEvents).toBe(expected);
  });

  it("paces heavy statements one at a time, bounds the idle, and refuses the queue after a failure", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const starts: number[] = [];
      const statement = (ms: number, fail = false) => async () => {
        starts.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, ms));
        if (fail) throw new Error("overloaded");
      };
      const run = createPacedBlacklistStatementRunner({ idleUntilMs: 9_000 });
      const settled = Promise.allSettled([run(statement(1_000)), run(statement(2_000)), run(statement(100, true)), run(statement(100))]);
      await vi.runAllTimersAsync();
      // 1 s of work idles 3 s; 2 s would idle to 12 s but stops at the 9 s bound.
      expect(starts).toEqual([0, 4_000, 9_000]);
      expect((await settled).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "rejected", "rejected"]);
    } finally { vi.useRealTimers(); }
  });

  it("starts no queued statement after an abort, even with no idle time left", async () => {
    const controller = new AbortController();
    const run = createPacedBlacklistStatementRunner({ idleUntilMs: 0, signal: controller.signal });
    const second = vi.fn(async () => undefined);
    const settled = await Promise.allSettled([run(async () => controller.abort(new Error("cancelled"))), run(second)]);
    expect(settled.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(second).not.toHaveBeenCalled();
  });

  it.each([null, "captured"])("publishes no gap snapshot read before a repair rotated generation %s", async (generation) => {
    const now = 1_800_000_000;
    const { sqlite, db } = fixtures.open();
    if (generation) insertRow(sqlite, "cache", { key: "blacklist:derived-generation", value: generation, updated_at: now });
    insertEvent(sqlite, { id: "gap", timestamp: now, amount_status: "recoverable_pending" });
    const snapshots = () => sqlite.prepare("SELECT key FROM cache WHERE key LIKE '%gap-metrics%'").all();
    let reads = 0;
    const repairAfterFirstRead = async <T>(statement: () => Promise<T>) => {
      const result = await statement();
      if (++reads === 1) {
        await invalidateBlacklistDerivedCaches(db);
        sqlite.exec("UPDATE blacklist_events SET amount_status = 'resolved'");
      }
      return result;
    };
    expect(await materializeBlacklistGapMetrics(db, now, undefined, now, repairAfterFirstRead))
      .toMatchObject({ written: 0, metrics: { missingAmounts: 1 } });
    expect(snapshots()).toEqual([]);
    expect(await materializeBlacklistGapMetrics(db, now)).toMatchObject({ written: 2, metrics: { missingAmounts: 0 } });
    expect(snapshots()).toHaveLength(2);
  });

  it.each([
    ["blacklist-summary-quarterly-event-counts", 2], ["blacklist-reconciliation-status-latest", 7],
  ])("runs producer reads one at a time and starts none after %s fails", async (failing, expectedReads) => {
    const { db } = fixtures.open();
    const gapMetrics = await queryBlacklistGapMetrics(db, 1_800_000_000);
    let active = 0, overlapped = false, reads = 0;
    const pacedRunner = createPacedBlacklistStatementRunner({ idleUntilMs: 0 });
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.includes(failing)) throw new Error("read failed");
      return prepare(sql);
    };
    const runStatement: typeof pacedRunner = (statement) => pacedRunner(async () => {
      reads++;
      overlapped ||= ++active > 1;
      try { return await statement(); } finally { active--; }
    });
    const fence = await captureBlacklistSummaryFence(db);
    await expect(buildSnapshot(db, 1_800_000_000, null, undefined, fence, undefined, { gapMetrics, runStatement }))
      .rejects.toThrow("read failed");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([reads, active, overlapped]).toEqual([expectedReads, 0, false]);
  });

  it("materializes full and core producer snapshots from one live full query", async () => {
    const db = mockD1([...gapTables, { match: "blacklist-gap-metrics-cache-write", rows: [], runMeta: { changes: 1 } }]);
    const result = await materializeBlacklistGapMetrics(db, 1_700_000_000, 86_400, 1_699_999_000);
    expect(result).toEqual({ written: 2, metrics: expect.objectContaining({ totalEvents: coreMetrics.totalEvents }) });
    const writes = db.getHistory().filter((entry) => entry.sql.includes("blacklist-gap-metrics-cache-write"));
    expect(writes.map((entry) => entry.binds[0]).sort()).toEqual([
      "blacklist:gap-metrics:producer:v3:86400:core",
      "blacklist:gap-metrics:producer:v3:86400:full",
    ]);
    expect(writes.every((entry) => entry.binds[2] === 1_699_999_000)).toBe(true);
    expect(writes.every((entry) => (JSON.parse(String(entry.binds[1])) as { materializedAt?: number }).materializedAt === 1_700_000_000))
      .toBe(true);
    for (const scan of ["blacklist-gap-aggregate", "blacklist-gap-status-distribution", "blacklist-gap-source-distribution"]) {
      expect(db.getHistory().filter((entry) => entry.sql.includes(scan)), scan).toHaveLength(1);
    }
    // No config has proven coverage: the counts are usable, but no snapshot may claim a freshness clock.
    const unproven = mockD1(gapTables);
    expect(await materializeBlacklistGapMetrics(unproven, 1_700_000_000, 86_400, null)).toEqual({ ...result, written: 0 });
  });
});

describe("loadBlacklistReconciliationStatus", () => {
  const loadStatus = (row?: Record<string, unknown>) => loadBlacklistReconciliationStatus(mockD1([
    row ? { match: "blacklist-reconciliation-status-latest", rows: [row] } : { match: "blacklist-reconciliation-status-latest", rows: [], first: null },
  ]));

  it("returns a neutral not-run status before the guarded action", async () => {
    expect(await loadStatus()).toMatchObject({
      status: "not-run", expectedEventCount: 0, unresolvedManifestGapCount: 0, tronAtSafeHead: false, arbitrumAtSafeHead: false,
    });
  });

  it("returns recorded event parity and safe-head status for a verified run", async () => {
    expect(await loadStatus(makeBlacklistReconciliationStatusRow())).toMatchObject({
      status: "verified",
      bookmarkRecorded: true,
      runId: "run-1",
      expectedEventCount: 86,
      presentEventCount: 86,
      missingEventCount: 0,
      unresolvedManifestGapCount: 0,
      tronAtSafeHead: true,
      arbitrumAtSafeHead: true,
    });
  });

  it("requires each safe-head conjunct independently", async () => {
    for (const [cursor, head, expected] of [[null, 100, false], [100, null, false], [99, 100, false], [100, 100, true]] as const) {
      const status = await loadStatus({
        ...makeBlacklistReconciliationStatusRow(),
        tron_cursor_after: cursor, tron_safe_head: head,
        arbitrum_min_cursor: cursor, arbitrum_min_safe_head: head,
        arbitrum_expected_config_count: 2, arbitrum_at_safe_head_count: 2,
      });
      expect([status.tronAtSafeHead, status.arbitrumAtSafeHead]).toEqual([expected, expected]);
    }
    for (const [expectedCount, actualCount] of [[0, 0], [2, 1]]) {
      const status = await loadStatus({
        ...makeBlacklistReconciliationStatusRow(),
        arbitrum_min_cursor: 100, arbitrum_min_safe_head: 100,
        arbitrum_expected_config_count: expectedCount, arbitrum_at_safe_head_count: actualCount,
      });
      expect(status.arbitrumAtSafeHead).toBe(false);
    }
  });

  it("does not publish a verified status that contradicts its derived safe-head state", async () => {
    const status = await loadStatus(makeBlacklistReconciliationStatusRow({ arbitrum_min_cursor: 500, arbitrum_min_safe_head: 600 }));
    expect(status.arbitrumAtSafeHead).toBe(false);
    expect(status.status).toBe("unknown");
  });

  it("redacts legacy run IDs that embedded the D1 Time Travel bookmark", async () => {
    const bookmark = "sensitive-d1-time-travel-bookmark";
    const status = await loadStatus(makeBlacklistReconciliationStatusRow({ run_id: `night-watch-usdt-tron-2026-07-09:${bookmark}`, bookmark }));
    expect(status.runId).toBe("night-watch-usdt-tron-2026-07-09:bookmark-redacted");
    expect(status.bookmarkRecorded).toBe(true);
    expect(JSON.stringify(status)).not.toContain(bookmark);
  });

});

const INDEX = "idx_blacklist_semantic_identity";

describe("indexed canonical blacklist exclusion", () => {
  afterEach(fixtures.closeAll);

  it("seeks aliased peers by exact identity in the migrated schema", () => {
    const { sqlite } = fixtures.open();
    const predicate = blacklistCanonicalEventFilterSql();
    const queries = [
      `SELECT id FROM blacklist_events WHERE ${predicate}`,
      `SELECT COUNT(*) FROM blacklist_events WHERE ${predicate} AND stablecoin = 'USDC' AND chain_id = 'arbitrum'`,
      `SELECT amount_status, COUNT(*) FROM blacklist_events WHERE ${predicate} AND event_type IN ('blacklist', 'destroy') GROUP BY amount_status`,
      `SELECT stablecoin, event_type, SUM(amount_usd_at_event) FROM blacklist_events WHERE ${predicate} GROUP BY stablecoin, event_type`,
      `WITH ranked AS (SELECT id, ROW_NUMBER() OVER (PARTITION BY stablecoin, chain_id, address, event_type ORDER BY timestamp DESC) AS rn FROM blacklist_events WHERE ${predicate}) SELECT id FROM ranked WHERE rn = 1`,
      `SELECT e.id FROM blacklist_events AS e WHERE ${blacklistCanonicalEventFilterSql("e")}`,
    ];
    for (const query of queries) {
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as Array<{ detail: string }>;
      expect(plan.map((row) => row.detail).filter((detail) => /\bpeer\b/.test(detail))).toEqual([
        expect.stringMatching(new RegExp(`^SEARCH peer USING INDEX ${INDEX} \\(<expr>=\\?\\)$`)),
      ]);
    }
    const countPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${blacklistCanonicalEventCountSql()}`).all() as Array<{ detail: string }>;
    expect(countPlan.map((row) => row.detail)).toEqual(["CO-ROUTINE (subquery-1)", `SCAN blacklist_events USING INDEX ${INDEX}`, "SCAN (subquery-1)"]);
    // The production baseline DDL is idempotent, not just an equivalent test-only index.
    sqlite.exec(baselineCreateStatement(INDEX));
  });

  it("uses the same full-ledger index for the actual insertion guard, including suppressed identities", async () => {
    const { sqlite } = fixtures.open();
    let insertSql = "";
    const db = createSqliteD1(sqlite, { onRun: (sql) => { insertSql = sql; } });
    const tx = "0xabc";
    const suppressed = makePendingBlacklistRow({
      id: `ethereum-${tx}-0xa`, chain_id: "ethereum", tx_hash: tx, suppression_reason: "mirror",
    });
    expect(await insertBlacklistRows(db, [suppressed])).toBe(1);
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${insertSql}`).all(...Array(25).fill(null), "ethereum:0xabc:000000000000000a:0") as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail)).toContain(
      `SEARCH blacklist_events USING COVERING INDEX ${INDEX} (<expr>=?)`,
    );
    const duplicate = { ...suppressed, id: `ethereum-${tx}-10`, suppression_reason: null };
    expect(await insertBlacklistRows(db, [duplicate])).toBe(0);
    const fallback = makePendingBlacklistRow({ id: "fallback-insertion", tx_hash: "" });
    expect(await insertBlacklistRows(db, [fallback])).toBe(1);
    expect(await insertBlacklistRows(db, [fallback])).toBe(0);
    expect(sqlite.prepare("SELECT id FROM blacklist_events ORDER BY id").all()).toEqual([
      { id: suppressed.id }, { id: fallback.id },
    ]);
  });

  it("preserves unindexed row membership, fallback identities, suppression and lexical id ties", () => {
    const { sqlite } = fixtures.open();
    const rows: Array<[string, string, string, string | null]> = [
      ["ethereum-0xabc-0xa", "ethereum", "0xabc", null],
      ["ethereum-0xabc-10", "ethereum", "0xabc", null],
      ["ethereum-0xabc-00010", "ethereum", "0xabc", null],
      ["ethereum-0xabc-10-0", "ethereum", "0xabc", null],
      ["ethereum-0xabc-000010", "ethereum", "0xabc", "mirror"],
      ["ethereum-0xabc-10-1", "ethereum", "0xabc", null],
      ["ethereum-0xabc-0xa-01", "ethereum", "0xabc", null],
      ["ethereum-0xDEF-0Xb", "ethereum", "0xDEF", null],
      ["ethereum-0xdef-11", "ethereum", "0xdef", null],
      ["arbitrum-0xabc-10", "arbitrum", "0xabc", null],
      ["fallback-legacy", "ethereum", "0xabc", null],
      ["fallback-empty-tx", "ethereum", "", null],
      ["fallback-suppressed", "ethereum", "0xabc", "mirror"],
      // A fallback id can itself equal another row's parsed identity; never
      // narrow equality to chain/tx alone or assume fallback rows are unique.
      ["ethereum:0xabc:000000000000000a:0", "arbitrum", "different", null],
      ["ethereum-0xonly-00", "ethereum", "0xonly", "mirror"],
      ["ethereum-0xonly-0", "ethereum", "0xonly", null],
    ];
    for (const [id, chain_id, tx_hash, suppression_reason] of rows) {
      insertEvent(sqlite, { id, chain_id, address: "0x1", tx_hash, timestamp: 1800000000, suppression_reason });
    }

    const referencePredicate = `blacklist_events.suppression_reason IS NULL AND NOT EXISTS (
      SELECT 1 FROM blacklist_events AS peer NOT INDEXED
      WHERE (${blacklistEventIdentitySql("peer")}) = (${blacklistEventIdentitySql("blacklist_events")})
        AND peer.suppression_reason IS NULL AND peer.id < blacklist_events.id
    )`;
    const select = (predicate: string) => sqlite.prepare(`SELECT id FROM blacklist_events WHERE ${predicate} ORDER BY id`).all();
    const expectedIds = [
      "arbitrum-0xabc-10", "ethereum-0xDEF-0Xb", "ethereum-0xabc-00010",
      "ethereum-0xabc-0xa-01", "ethereum-0xonly-0", "fallback-empty-tx", "fallback-legacy",
    ];
    const reference = select(referencePredicate);
    expect(reference.map((row) => row.id)).toEqual(expectedIds);
    expect(select(blacklistCanonicalEventFilterSql())).toEqual(reference);
    expect(sqlite.prepare(blacklistCanonicalEventCountSql()).get()).toEqual({ total: reference.length });

    sqlite.exec(`DROP INDEX ${INDEX}`);
    expect(select(blacklistCanonicalEventFilterSql())).toEqual(reference);
    sqlite.exec(baselineCreateStatement(INDEX));
    expect(select(blacklistCanonicalEventFilterSql())).toEqual(reference);

    // Suppression changes still filter peers after seeking their full-ledger identity.
    sqlite.prepare("UPDATE blacklist_events SET suppression_reason = 'mirror' WHERE id = ?").run("ethereum-0xabc-00010");
    expect(select(blacklistCanonicalEventFilterSql())).toEqual(select(referencePredicate));
    sqlite.prepare("UPDATE blacklist_events SET suppression_reason = NULL WHERE id = ?").run("ethereum-0xabc-000010");
    expect(select(blacklistCanonicalEventFilterSql())).toEqual(select(referencePredicate));
    expect(select(blacklistCanonicalEventFilterSql()).map((row) => row.id)).toContain("ethereum-0xabc-000010");
  });
});
