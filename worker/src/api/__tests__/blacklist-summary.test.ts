import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type MockTableConfig, mockD1 } from "@shared/test-utils/mock-d1";
import { makeBlacklistRow } from "../../test-helpers/__shared/fixtures";
import { CONTRACT_CONFIGS, type ContractEventConfig } from "../../lib/blacklist-contracts";
import { handleBlacklistSummary, materializeBlacklistSummarySnapshot } from "../../lib/blacklist-summary-service";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { BlacklistSummaryResponse } from "@shared/types/blacklist";
import {
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION,
} from "../../lib/blacklist-cache-keys";
import { balanceRow, makeValidSummaryPayload } from "./blacklist-summary.test-support";

const queryRows = (match: string, rows: MockTableConfig["rows"] = []): MockTableConfig => ({ match, rows });
const queryFirst = (match: string, first: MockTableConfig["first"]): MockTableConfig => ({ match, rows: [], first });
const nowSec = () => Math.floor(Date.now() / 1000);

type Summary = Required<BlacklistSummaryResponse>;
const readSummary = async (db: D1Database) => readJsonResponse<Summary>(await handleBlacklistSummary(db), 200);

const sqliteFixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  sqliteFixtures.closeAll();
  vi.useRealTimers();
});

function makeBlacklistSummaryFallbackTables() {
  return [
    queryFirst("blacklist-summary-fence-capture", { generation: null, summaryValue: null, rollbackValue: null, rollbackUpdatedAt: null }),
    ...["blacklist_events", "blacklist_current_balances"].map((table) => ({
      match: "SELECT value FROM cache WHERE key = ?",
      matchBinds: [`blacklist:identity-reconcile:v1:${table}`],
      rows: [], first: null,
    })),
    queryRows("SELECT id, stablecoin, chain_id, address, config_key, contract_address"),
    queryRows("INSERT INTO cache"),
    // P3-16 item 4 / BMT-23 rider: cold request materialization uses a durable D1 claim.
    { match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: ["blacklist-summary:request-materialization-claim"], rows: [], first: null },
    { match: "INSERT OR IGNORE INTO cache", rows: [], runMeta: { changes: 1 } },
    { match: "UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?", rows: [], runMeta: { changes: 1 } },
    queryFirst("blacklist-summary-snapshot-read", null),
    queryRows("blacklist-summary-per-coin-event-counts"),
    queryRows("blacklist-summary-quarterly-event-counts"),
    queryRows("blacklist-summary-per-coin-recent-7d"),
    queryFirst("blacklist-summary-public-aggregate", { total: 0, max_ts: null, recent_30d: 0, recent_24h: 0 }),
    queryRows("FROM blacklist_current_balances"),
    queryRows("blacklist-summary-latest-event-type-history"),
    queryFirst("blacklist-gap-metrics-cache-read", null),
    queryFirst("blacklist-gap-aggregate", {
      total: 0, missing: 0, missing_recent: 0, oldest_gap_age_sec: null, never_attempted: 0, repeated_failures: 0, unrecoverable: 0,
    }),
    queryRows("blacklist-gap-status-distribution"),
    queryRows("blacklist-gap-source-distribution"),
    queryRows("blacklist-gap-metrics-cache-write"),
    queryFirst("blacklist-reconciliation-status-latest", null),
    queryRows("FROM blacklist_sync_state"),
    queryFirst("cron_runs", null),
    queryRows("blacklist-summary-snapshot-write"),
    queryRows("DELETE FROM cache WHERE key = ? AND changes() = 1"),
  ];
}

function snapshotCacheDb(row: Record<string, unknown>, withFallback = false) {
  return mockD1([
    queryRows("blacklist-summary-snapshot-read", [row]),
    ...(withFallback ? makeBlacklistSummaryFallbackTables() : []),
  ]);
}

function snapshotJson(payload: unknown, now: number, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ version: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION, generation: null, materializedAt: now, freshnessTs: now, ...extra, payload });
}

function summaryDb(opts: {
  groupBy?: MockTableConfig["rows"];
  latest?: MockTableConfig["rows"];
  total?: MockTableConfig["first"];
  balances?: MockTableConfig["rows"];
  quarters?: MockTableConfig["rows"];
  cronStartedAt?: number | null;
  extra?: MockTableConfig[];
} = {}) {
  return mockD1([
    ...(opts.extra ?? []),
    queryRows("GROUP BY stablecoin, event_type", opts.groupBy ?? []),
    queryRows("latest_event_type", opts.latest ?? []),
    queryFirst("COUNT(*) AS total", opts.total ?? { total: 0, max_ts: null, recoverable_gap: 0, recent_30d: 0, recent_24h: 0 }),
    queryRows("FROM blacklist_current_balances", opts.balances ?? []),
    queryRows("quarter_sort_key", opts.quarters ?? []),
    queryFirst("cron_runs", { started_at: opts.cronStartedAt ?? null }),
    ...makeBlacklistSummaryFallbackTables(),
  ]);
}

describe("handleBlacklistSummary", () => {
  it("keeps raw gap counts visible while queued proofs do not degrade summary status", async () => {
    const tables = makeBlacklistSummaryFallbackTables().map((table) => table.match === "blacklist-gap-aggregate"
      ? { ...table, first: { total: 100, missing: 5, missing_recent: 0, classification_missing: 0, classification_watch: 5 } }
      : table);
    const body = await readSummary(mockD1(tables));
    expect(body.stats.recoverableGapCount).toBe(5);
    expect(body.dataQuality).toMatchObject({
      status: "ok",
      amountGaps: { totalEvents: 100, recoverable: 5, recentRecoverable: 0, missingRatio: 0.05, recentWindowSec: 86_400 },
    });
    expect(JSON.stringify(body)).not.toMatch(/classificationMissingAmounts|classificationWatchCount/);
  });

  it.each([
    ["blacklist-summary-public-aggregate", "blacklist-summary-aggregate-missing"],
    ["blacklist-gap-aggregate", "blacklist-gap-aggregate-missing"],
  ])("returns unavailable for absent %s without persisting a summary", async (match, reason) => {
    const db = mockD1(makeBlacklistSummaryFallbackTables().map((table) => table.match === match ? { ...table, first: null } : table));
    const response = await handleBlacklistSummary(db);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: reason });
    expect(db.getHistory().some((entry) => entry.sql.includes("blacklist-summary-snapshot-write"))).toBe(false);
  });

  it("serves an actual producer snapshot through the public cache reader", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = nowSec();
    expect(await materializeBlacklistSummarySnapshot(db, now, now - 30)).toEqual({ written: true });
    const stored = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?")
      .get(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY) as { value: string; updated_at: number };
    const snapshot = JSON.parse(stored.value) as { payload: BlacklistSummaryResponse };
    expect(snapshot).toMatchObject({
      version: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION, generation: null, materializedAt: now, freshnessTs: now - 30,
      payload: { totalEvents: 0, chart: [] },
    });
    expect(stored.updated_at).toBe(now);
    expect(await readSummary(db)).toEqual(snapshot.payload);
  });

  it.each(["newer rollback snapshot", "rollback repair generation"])("rebuilds after a %s", async (transition) => {
    const { sqlite, db } = sqliteFixtures.open();
    const now = nowSec();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now * 1000);
    const insert = sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
       timestamp, amount_usd_at_event, explorer_tx_url, explorer_address_url)
      VALUES (?, 'USDC', 'ethereum', 'Ethereum', ?, '0xaddress', ?, ?, ?, 125, '', '')`);
    insert.run("freeze", "blacklist", "0xfreeze", 1, now - 10);
    expect(await materializeBlacklistSummarySnapshot(db, now - 1, now - 1)).toEqual({ written: true });
    expect(await readSummary(db)).toMatchObject({ totalEvents: 1, stats: { activeAddressCount: 1 } });

    insert.run("release", "unblacklist", "0xrelease", 2, now - 5);
    if (transition === "newer rollback snapshot") {
      sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(
        "blacklist:summary:producer:v5",
        JSON.stringify({ version: 5, materializedAt: now, freshnessTs: now, payload: { ...makeValidSummaryPayload(), totalEvents: 99 } }),
        now,
      );
    } else {
      sqlite.prepare("INSERT INTO cache VALUES ('blacklist:derived-generation', 'rollback-rotation', ?)").run(now);
    }
    expect(await readSummary(db)).toMatchObject({ totalEvents: 2, stats: { activeAddressCount: 0, activeFrozenTotal: 0 } });
    const rebuilt = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY);
    expect(JSON.parse(String(rebuilt?.value))).toMatchObject({ version: 6, payload: { totalEvents: 2 } });
  });

  it.each([0, 60, 86400])("serves retained snapshots aged %ss without live scans, hydration or freshness rewrites", async (age) => {
    const snapshotAt = nowSec() - age;
    const payload: Record<string, unknown> = { ...makeValidSummaryPayload(), totalEvents: 7, additiveField: { retained: true } };
    delete payload.reconciliation;
    const db = snapshotCacheDb({ generation: null, value: snapshotJson(payload, snapshotAt), updated_at: snapshotAt });
    const response = await handleBlacklistSummary(db);
    const body = await response.json() as typeof payload;
    expect(body).toEqual(payload);
    expect(body.reconciliation).toBeUndefined();
    expect(Number(response.headers.get("X-Data-Age"))).toBeGreaterThanOrEqual(age);
    expect(db.getHistory()).toHaveLength(1);
    expect(db.getHistory()[0].sql).toContain("blacklist-summary-snapshot-read");
  });

  it.each(["missing", "lookup_failed"] as const)("preserves %s authority in retained summary snapshots", async (freshnessStatus) => {
    const now = nowSec();
    const payload = makeValidSummaryPayload();
    const db = snapshotCacheDb({
      generation: null, key: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
      value: snapshotJson(payload, now, { freshnessTs: null, freshnessStatus }), updated_at: now,
    });
    const response = await handleBlacklistSummary(db);
    expect(await response.json()).toEqual(payload);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Data-Age")).toBe("unavailable");
    expect(response.headers.get("X-Data-Freshness")).toBe(freshnessStatus === "missing" ? "stale" : "unknown");
  });

  it.each(["stats", "chart", "coverage"])("rejects malformed nested cached %s rather than serving it", async (field) => {
    const payload = makeValidSummaryPayload();
    payload[field] = field === "chart" || field === "chains" ? [{}] : {};
    payload.totalEvents = 99;
    const db = snapshotCacheDb({ generation: null, value: snapshotJson(payload, nowSec()) }, true);
    expect((await readSummary(db)).totalEvents).toBe(0);
    expect(db.getHistory().some((entry) => entry.sql.includes("blacklist-summary-public-aggregate"))).toBe(true);
  });

  it.each(["coverage", "freezeLedgerMeta", "dataQuality", "methodology"])(
    "requires current-version cached %s even though public responses allow omission",
    async (field) => {
      const payload = makeValidSummaryPayload();
      delete payload[field];
      payload.totalEvents = 99;
      const db = snapshotCacheDb({ generation: null, value: snapshotJson(payload, nowSec()) }, true);
      expect((await readSummary(db)).totalEvents).toBe(0);
    },
  );

  it("falls back from corrupt producer snapshots and counts other provider coverage", async () => {
    const originalConfigCount = CONTRACT_CONFIGS.length;
    const syntheticOtherConfig: ContractEventConfig = {
      configKey: "synthetic-other-provider",
      chain: { chainId: "synthetic-other", chainName: "Synthetic Other", evmChainId: null, explorerUrl: "https://example.invalid", type: "other" },
      stablecoinId: "tether", stablecoin: "USDT", contractAddress: "synthetic-other-token", decimals: 6,
      events: [{ signature: "SyntheticBlacklist(address)", topicHash: "0xsynthetic", eventType: "blacklist", hasAmount: false }],
    };
    CONTRACT_CONFIGS.push(syntheticOtherConfig);
    try {
      const db = snapshotCacheDb({ key: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, value: "{", updated_at: nowSec() }, true);
      const body = await (await handleBlacklistSummary(db)).json() as Summary;
      expect(body.coverage.counts.byProviderSource.other).toBe(1);
      expect(db.getHistory().some((entry) => entry.sql.includes("blacklist-summary-public-aggregate"))).toBe(true);
    } finally {
      CONTRACT_CONFIGS.splice(originalConfigCount);
    }
  });

  it("returns summary stats, chart payload, and chain options", async () => {
    const db = summaryDb({
      extra: [queryRows("per_coin_recent_7d", [
        { stablecoin: "USDT", event_type: "blacklist", n: 2 },
        { stablecoin: "USDT", event_type: "destroy", n: 1 },
        { stablecoin: "USDC", event_type: "unblacklist", n: 3 },
      ])],
      groupBy: [
        { stablecoin: "USDT", event_type: "blacklist", n: 1, usd_sum: 1000, usd_known: 1 },
        { stablecoin: "USDC", event_type: "destroy", n: 1, usd_sum: 500, usd_known: 1 },
      ],
      latest: [
        makeBlacklistRow({ id: "bl-usdt", address: "0x111", timestamp: 1_777_000_000 }),
        makeBlacklistRow({ id: "bl-usdc", stablecoin: "USDC", chain_id: "base", chain_name: "Base", event_type: "destroy", amount_native: 500, amount_usd_at_event: 500, timestamp: 1_777_000_100 }),
      ],
      total: { total: 2, max_ts: 1_777_000_100, recoverable_gap: 0, recent_30d: 2, recent_24h: 2 },
      balances: [balanceRow("USDT", "ethereum", "0x111", 1250, 1_777_000_150)],
      // Timestamp 1_777_000_000 (USDT blacklist event) -> bucket 8105 (Q2 2026): year*4 + floor(month/3).
      quarters: [
        { stablecoin: "USDT", quarter_sort_key: 8105, event_type: "blacklist", n: 1 },
        { stablecoin: "USDC", quarter_sort_key: 8105, event_type: "destroy", n: 1 },
      ],
      cronStartedAt: 1_777_000_200,
    });
    const body = await readSummary(db);
    expect(body.totalEvents).toBe(2);
    expect(body.stats).toMatchObject({
      usdtBlacklisted: 1, usdcBlacklisted: 0, destroyedTotal: 500, recentCount24h: 2,
      activeAddressCount: 1, activeFrozenTotal: 1250, trackedAddressCount: 1, trackedFrozenTotal: 1250,
      perCoinFrozenAddressCount: { USDT: 1, USDC: 0 },
      perCoinFrozenTotal: { USDT: 1250, USDC: 0 },
      perCoinDestroyedTotal: { USDC: 500, USDT: 0 },
    });
    expect(body.chart[0]?.total).toBe(1250);
    expect(body.chains.some((chain) => chain.id === "ethereum")).toBe(true);
    expect(body.chains.some((chain) => chain.id === "base")).toBe(true);
    expect(body.coverage.counts.supportedConfigs).toBeGreaterThan(0);
    expect(body.coverage.counts.byProviderSource["evm-logs"]).toBeGreaterThan(0);
    expect(body.freezeLedgerMeta).toMatchObject({
      totalRows: 1,
      statusDistribution: { resolved: 1 },
      sourceDistribution: { current_balance: 1 },
      gaps: { recoverable: 0, unrecoverable: 0 },
    });
    expect(body.dataQuality.coverage.supportedConfigs).toBe(body.coverage.counts.supportedConfigs);
    expect(body.stats.perCoinQuarterlyEventTypes.USDT).toHaveLength(1);
    expect(body.stats.perCoinQuarterlyEventTypes.USDT[0]).toMatchObject({ blacklist: 1, unblacklist: 0, destroy: 0 });
    expect(body.stats.perCoinQuarterlyEventTypes.USDC[0]).toMatchObject({ blacklist: 0, unblacklist: 0, destroy: 1 });
    // The public summary retains per-coin 7d event-type counts, zero-defaulted for inactive coins.
    expect(body.stats.perCoinRecentEventTypes.USDT).toEqual({ freezes: 2, destroys: 1, releases: 0 });
    expect(body.stats.perCoinRecentEventTypes.USDC).toEqual({ freezes: 0, destroys: 0, releases: 3 });
    expect(body.stats.perCoinRecentEventTypes.PAXG).toEqual({ freezes: 0, destroys: 0, releases: 0 });
  });

  it("summarizes current-balance cache gaps without counting destroy rows as frozen", async () => {
    const observedAt = 1_777_000_300;
    const db = summaryDb({
      groupBy: [
        { stablecoin: "USDC", event_type: "blacklist", n: 2, usd_sum: 500, usd_known: 2 },
        { stablecoin: "USDT", event_type: "blacklist", n: 1, usd_sum: 300, usd_known: 1 },
        { stablecoin: "USDT", event_type: "destroy", n: 1, usd_sum: 300, usd_known: 1 },
      ],
      latest: [
        makeBlacklistRow({ id: "USDC:ethereum:0xactive", stablecoin: "USDC", address: "0xactive", timestamp: 1_777_000_000 }),
        makeBlacklistRow({ id: "USDT:tron:TRdestroyed-blacklist", chain_id: "tron", chain_name: "Tron", address: "TRdestroyed", timestamp: 1_777_000_000 }),
        makeBlacklistRow({ id: "USDT:tron:TRdestroyed-destroy", chain_id: "tron", chain_name: "Tron", event_type: "destroy", address: "TRdestroyed", timestamp: 1_777_000_100 }),
        makeBlacklistRow({ id: "USDC:polygon:0xother", stablecoin: "USDC", chain_id: "polygon", chain_name: "Polygon", address: "0xother", timestamp: 1_777_000_050 }),
      ],
      total: { total: 4, max_ts: 1_777_000_100, recoverable_gap: 1, recent_30d: 0, recent_24h: 0 },
      balances: [
        balanceRow("USDC", "base", "0xgap", null, observedAt, { status: "recoverable_pending", attempt_count: 2, last_error_class: "rpc_timeout" }),
        balanceRow("USDC", "ethereum", "0xactive", 500, observedAt),
        balanceRow("USDT", "tron", "TRdestroyed", 300, observedAt, { source: "destroy_event" }),
        balanceRow("USDC", "polygon", "0xother", 25, observedAt, { source: "reconciled_snapshot" }),
      ],
      cronStartedAt: observedAt,
    });
    const json = await readSummary(db);
    expect(json.stats).toMatchObject({
      activeAddressCount: 3, activeFrozenTotal: 525, activeAmountGapCount: 0, frozenAddresses: 2,
      perCoinFrozenAddressCount: { USDC: 2, USDT: 0 },
      perCoinFrozenTotal: { USDC: 525, USDT: 0 },
    });
    expect(json.chart[0]?.total).toBe(825);
    expect(json.freezeLedgerMeta).toMatchObject({
      statusDistribution: { recoverable_pending: 1 },
      sourceDistribution: { destroy_event: 1, reconciled_snapshot: 1 },
    });
  });

  it("derives perCoinBlacklistCounts and preserves required stats", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const insert = sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
       timestamp, amount_usd_at_event, explorer_tx_url, explorer_address_url)
      VALUES (?, ?, 'ethereum', 'Ethereum', ?, '0xa', ?, ?, ?, ?, '', '')`);
    for (const [index, [coin, event, amount]] of [
      ["USDC", "blacklist", 1000], ["USDC", "unblacklist", 0], ["USDT", "destroy", 500],
    ].entries()) insert.run(String(index), coin, event, String(index), index, 1_700_000_000 + index, amount);
    const json = await readSummary(db);
    expect(json.stats).toMatchObject({
      usdcBlacklisted: 1, usdtBlacklisted: 0, destroyedTotal: 500,
      perCoinBlacklistCounts: { USDC: 1 },
      perCoinTotalEvents: { USDC: 2, USDT: 1, PAXG: 0 },
    });
    expect(json.stats.recoverableGapCount).toBeDefined();
    expect(json.stats.recentCount).toBeDefined();
    expect(json.stats.recentCount24h).toBeDefined();
  });

  it("scopes recoverableGapCount to recoverable blacklist and destroy amount gaps", async () => {
    const db = summaryDb({
      total: { total: 5, max_ts: 1_700_200_000, recoverable_gap: 5, recent_30d: 0, recent_24h: 0 },
      extra: [
        queryFirst("blacklist-gap-aggregate", {
          total: 4, missing: 2, missing_recent: 1, oldest_gap_age_sec: 100, never_attempted: 1, repeated_failures: 1, unrecoverable: 0,
        }),
        queryRows("blacklist-gap-status-distribution", [{ amount_status: "resolved", n: 2 }, { amount_status: "recoverable_pending", n: 2 }]),
        queryRows("blacklist-gap-source-distribution", [{ amount_source: "event", n: 2 }, { amount_source: "unavailable", n: 2 }]),
      ],
    });
    const json = await readSummary(db);
    expect(json.stats.recoverableGapCount).toBe(2);
    expect(json.freezeLedgerMeta.gaps).toMatchObject({ recoverable: 2, recentRecoverable: 1 });
    expect(json.dataQuality.amountGaps).toMatchObject({ totalEvents: 4, recoverable: 2 });
  });

  it("does not mark data quality stale from historical bootstrap rows alone", async () => {
    const now = nowSec();
    const db = summaryDb({
      total: { total: 1, max_ts: now, recent_30d: 1, recent_24h: 1 },
      balances: [
        balanceRow("USDC", "ethereum", "0xold", 1, now - 90 * 86400, { source: "bootstrap_log_scan", attempt_count: 0, last_attempted_at: null }),
        balanceRow("USDC", "ethereum", "0xfresh", 1, now),
      ],
      cronStartedAt: now,
    });
    const json = await readSummary(db);
    expect(json.freezeLedgerMeta.freshnessDistribution.stale).toBe(1);
    expect(json.freezeLedgerMeta.currentFreshnessDistribution!.stale).toBe(0);
    expect(json.dataQuality.freezeLedger).not.toHaveProperty("staleSnapshotCount");
    expect(json.dataQuality.freezeLedger.providerFailedCount).toBe(0);
    expect(json.dataQuality.status).toBe("ok");
  });

  it("keeps resolved old snapshots and permanent limitations out of the warning state", async () => {
    const now = nowSec();
    const db = summaryDb({
      total: { total: 4, max_ts: now, recent_30d: 1, recent_24h: 1 },
      balances: [balanceRow("USDT", "ethereum", "0xold-current", 1, now - 90 * 86400)],
      extra: [
        queryFirst("blacklist-gap-aggregate", {
          total: 4, missing: 0, missing_recent: 0, oldest_gap_age_sec: null, never_attempted: 0, repeated_failures: 0, unrecoverable: 2,
        }),
        queryRows("blacklist-gap-status-distribution", [{ amount_status: "resolved", n: 2 }, { amount_status: "permanently_unavailable", n: 2 }]),
        queryRows("blacklist-gap-source-distribution", [{ amount_source: "historical_balance", n: 2 }, { amount_source: "unavailable", n: 2 }]),
      ],
      cronStartedAt: now,
    });
    const json = await readSummary(db);
    expect(json.freezeLedgerMeta.currentFreshnessDistribution!.stale).toBe(1);
    expect(json.dataQuality.amountGaps.unrecoverable).toBe(2);
    expect(json.dataQuality.coverage.unsupportedDeferredConfigs).toBeGreaterThan(0);
    expect(json.dataQuality.freezeLedger.providerFailedCount).toBe(0);
    expect(json.dataQuality.status).toBe("ok");
    expect(json.dataQuality.warnings).toEqual([]);
  });

  it("keeps historical, NULL-timestamp, and provider-failed ledger rows in tracked totals", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const now = nowSec();
    const { sqlite, db } = sqliteFixtures.open();
    sqlite.function("unixepoch", nowSec);
    const insert = sqlite.prepare(`INSERT INTO blacklist_current_balances
      (id, stablecoin, chain_id, address, amount_native, amount_usd, source, status, observed_at,
       config_key, contract_address, last_successful_observed_at, attempt_count, last_attempted_at,
       last_error_class, consecutive_failures)
      VALUES (?, 'USDT', 'tron', ?, 100, 40, ?, ?, ?, 'tron-tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t', NULL, ?, 1, ?, ?, ?)`);
    // Resolved legacy row: NULL successful-observation timestamp must fall back to observed_at.
    insert.run("usdt:tron:legacy", "0xlegacy", "current_balance", "resolved", now - 90 * 86400, null, null, null, null);
    // Destroy snapshot: the event timestamp is the immutable success timestamp.
    insert.run("usdt:tron:destroy", "0xdestroy", "destroy_event", "resolved", now - 30 * 86400, now - 30 * 86400, null, null, null);
    // Provider-failed refresh: prior value retained with the failure visible.
    insert.run("usdt:tron:failed", "0xfailed", "current_balance", "provider_failed", now - 3 * 86400, now - 3 * 86400, now - 60, "provider_null", 2);
    insert.run("usdt:tron:fresh", "0xfresh", "current_balance", "resolved", now - 60, now - 60, null, null, null);

    const json = await readSummary(db);
    expect(json.stats).toMatchObject({ trackedAddressCount: 4, trackedFrozenTotal: 160, perCoinFrozenTotal: { USDT: 120 } });
    expect(json.freezeLedgerMeta).toMatchObject({ totalRows: 4, freshnessDistribution: { stale: 3 } });
    expect(json.dataQuality.freezeLedger.providerFailedCount).toBe(1);
    expect(json.dataQuality.status).toBe("degraded");
    expect(json.dataQuality.warnings).toContain("current-balance-provider-failures");
  });

  it("excludes only suppressed events from public aggregates", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const now = Date.now() / 1000;
    const { sqlite, db } = sqliteFixtures.open();
    sqlite.function("unixepoch", nowSec);
    const insert = sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
       timestamp, explorer_tx_url, explorer_address_url, suppression_reason)
      VALUES (?, 'USDC', 'ethereum', 'Ethereum', 'blacklist', ?, ?, 1, ?, '', '', ?)`);
    insert.run("public", "0xpublic", "0xpublic-tx", now - 60, null);
    insert.run("suppressed", "0xhidden", "0xhidden-tx", now - 30, "duplicate");
    const json = await readSummary(db);
    expect(json.totalEvents).toBe(1);
    expect(json.stats).toMatchObject({
      recentCount: 1, recentCount24h: 1,
      perCoinTotalEvents: { USDC: 1, USDT: 0 },
    });
    expect(json.stats.perCoinRecentEventTypes.USDC).toEqual({ freezes: 1, destroys: 0, releases: 0 });
    expect(json.stats.perCoinQuarterlyEventTypes.USDC).toEqual([{ quarter: "Q2 '26", blacklist: 1, unblacklist: 0, destroy: 0 }]);
    expect(json.stats.perCoinQuarterlyEventTypes.USDT).toEqual([]);
  });

  it("derives latest active identities from time and numeric execution position, not hash order", async () => {
    const db = summaryDb({
      groupBy: [
        { stablecoin: "USDC", event_type: "blacklist", n: 2, usd_sum: 0, usd_known: 2 },
        { stablecoin: "USDC", event_type: "unblacklist", n: 2, usd_sum: 0, usd_known: 2 },
      ],
      latest: ([
        ["11", "0x10", "blacklist", "0xstays-frozen", 1_700_100_000],
        ["ff", "0xf", "unblacklist", "0xstays-frozen", 1_700_100_000],
        ["ff", "0xf", "blacklist", "0xgets-unfrozen", 1_700_200_000],
        ["11", "0x10", "unblacklist", "0xgets-unfrozen", 1_700_200_000],
        ["ff", "0x11", "blacklist", "0xlater-still-frozen", 1_700_050_000],
        ["11", "0x1", "blacklist", "0xlater-still-frozen", 1_700_300_000],
      ] as const).map(([hash, position, event_type, address, timestamp]) => makeBlacklistRow({
        id: `ethereum-0x${hash.repeat(32)}-${position}`, tx_hash: `0x${hash.repeat(32)}`,
        stablecoin: "USDC", event_type, address, timestamp,
      })),
      total: { total: 6, max_ts: 1_700_300_000, recoverable_gap: 0, recent_30d: 0, recent_24h: 0 },
    });
    const json = await readSummary(db);
    expect(json.stats.frozenAddresses).toBe(2);
    expect(json.stats.perCoinFrozenAddressCount.USDC).toBe(2);
  });

  it("uses compact chronological history for blacklist to destroy summaries", async () => {
    const blacklistedAt = 1_704_067_200; // Q1 '24
    const destroyedAt = 1_712_534_400; // Q2 '24
    const observedAt = 1_767_225_600; // Q1 '26; should not drive chart attribution
    const db = summaryDb({
      groupBy: [
        { stablecoin: "USDT", event_type: "blacklist", n: 1, usd_sum: 100, usd_known: 1 },
        { stablecoin: "USDT", event_type: "destroy", n: 1, usd_sum: 100, usd_known: 1 },
      ],
      latest: [
        makeBlacklistRow({ id: "blacklist-prior", address: "0xdestroyed", amount_native: 100, amount_usd_at_event: 100, timestamp: blacklistedAt }),
        makeBlacklistRow({ id: "destroy-latest", event_type: "destroy", address: "0xdestroyed", amount_native: 100, amount_usd_at_event: 100, timestamp: destroyedAt }),
      ],
      total: { total: 2, max_ts: destroyedAt, recoverable_gap: 0, recent_30d: 0, recent_24h: 0 },
      balances: [balanceRow("USDT", "ethereum", "0xdestroyed", 100, observedAt, {
        id: "USDT:ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7:ethereum-0xdac17f958d2ee523a2206206994597c13d831ec7:0xdestroyed",
        config_key: "ethereum-0xdac17f958d2ee523a2206206994597c13d831ec7",
        contract_address: "0xdac17f958d2ee523a2206206994597c13d831ec7",
        source: "destroy_event", last_successful_observed_at: observedAt, consecutive_failures: 0,
      })],
    });
    const json = await readSummary(db);
    expect(json.stats).toMatchObject({ activeAddressCount: 1, activeFrozenTotal: 0 });
    expect(json.chart[0]).toMatchObject({ quarter: "Q1 '24", total: 100 });
    expect(db.getHistory().some((entry) => entry.sql.includes("latest_event_type_by_balance"))).toBe(false);
  });

  it("surfaces destroy-only coins without a freeze-ledger snapshot", async () => {
    const db = summaryDb({
      groupBy: [{ stablecoin: "USDT", event_type: "destroy", n: 2, usd_sum: 750, usd_known: 2 }],
      latest: [
        makeBlacklistRow({ id: "bl-usdt-d1", chain_id: "tron", chain_name: "Tron", event_type: "destroy", address: "TR1", timestamp: 1_777_000_000 }),
        makeBlacklistRow({ id: "bl-usdt-d2", chain_id: "tron", chain_name: "Tron", event_type: "destroy", address: "TR2", timestamp: 1_777_000_100 }),
      ],
      total: { total: 2, max_ts: 1_777_000_100, recoverable_gap: 0, recent_30d: 0, recent_24h: 0 },
      quarters: [{ stablecoin: "USDT", quarter_sort_key: 8105, event_type: "destroy", n: 2 }],
    });
    const json = await readSummary(db);
    expect(json.stats).toMatchObject({
      perCoinFrozenAddressCount: { USDT: 0 }, perCoinFrozenTotal: { USDT: 0 }, perCoinDestroyedTotal: { USDT: 750 },
    });
    expect(json.stats.perCoinQuarterlyEventTypes.USDT).toHaveLength(1);
    expect(json.stats.perCoinQuarterlyEventTypes.USDT[0]).toMatchObject({ blacklist: 0, unblacklist: 0, destroy: 2 });
  });

  it("zero-fills missing quarters between a coin's earliest and latest event", async () => {
    const db = summaryDb({
      groupBy: [{ stablecoin: "USDC", event_type: "blacklist", n: 3, usd_sum: 0, usd_known: 3 }],
      total: { total: 3, max_ts: 1_777_000_000, recoverable_gap: 0, recent_30d: 0, recent_24h: 0 },
      quarters: [
        { stablecoin: "USDC", quarter_sort_key: 8104, event_type: "blacklist", n: 1 },
        { stablecoin: "USDC", quarter_sort_key: 8106, event_type: "blacklist", n: 2 },
      ],
    });
    const points = (await readSummary(db)).stats.perCoinQuarterlyEventTypes.USDC;
    expect(points).toHaveLength(3);
    expect(points[0]).toMatchObject({ blacklist: 1, unblacklist: 0, destroy: 0 });
    expect(points[1]).toMatchObject({ blacklist: 0, unblacklist: 0, destroy: 0 });
    expect(points[2]).toMatchObject({ blacklist: 2, unblacklist: 0, destroy: 0 });
  });
});
