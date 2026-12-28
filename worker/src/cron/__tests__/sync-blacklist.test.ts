import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { matchCacheLookup, createMockD1Preset } from "@shared/test-utils/mock-d1";
import { mockFetch, type MockFetchOutcome } from "@shared/test-utils/mock-fetch";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import type * as AlchemyLogsModule from "../../lib/alchemy-logs";
import type * as TronOrderRecoveryModule from "../../lib/blacklist/tron-order-recovery";

const sqliteFixtures = createLatestSchemaFixtureTracker();

function installFetch(implementation: (request: Request) => Response | MockFetchOutcome | Promise<Response | MockFetchOutcome> = emptyTronResponse) {
  return mockFetch([{ match: () => true, respond: implementation }]);
}

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const emptyTronResponse = () => jsonResp({ success: true, data: [] });

vi.mock("../../lib/blacklist-contracts", async (imp) => {
  const lib = await imp<typeof import("../../lib/blacklist-contracts")>();
  const fixture = (chain: string, startBlock?: number) => {
    const [c] = lib.getBlacklistConfigsForSymbolAndChain(chain === "tron" ? "USDT" : "USDC", chain);
    return { ...c, startBlock, events: c!.events.slice(0, 1) };
  };
  return { ...lib, CONTRACT_CONFIGS: [fixture("ethereum", 1), fixture("base", 19_950_001), fixture("tron")],
    getBlacklistConfigsForSymbolAndChain: () => [], getBlacklistConfigByContract: () => undefined };
});

vi.mock("../../lib/blacklist/amount-recovery", { spy: true });
vi.mock("../../lib/blacklist/tron-amount-recovery", { spy: true });
vi.mock("../../lib/blacklist/tron-order-recovery", { spy: true });
vi.mock("../../lib/blacklist-gaps", { spy: true });
vi.mock("../../lib/alchemy-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof AlchemyLogsModule>()),
  fetchAlchemyLogs: vi.fn(async () => (completeLogPage([], 20000000))),
  getAlchemyBlockNumber: vi.fn(async () => 20000450),
  resolveBlockTimestamps: vi.fn(async () => new Map()),
}));

vi.mock("../../lib/evm-logs", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/evm-logs")>(),
  createRateLimiter: vi.fn((requestsPerSecond: number) =>
    Object.assign(async <T>(fn: () => Promise<T>) => fn(), { requestsPerSecond }),
  ),
  getEvmBlockNumber: vi.fn(async () => 20010000),
  fetchEvmLogsForTopicWithCompleteness: vi.fn(async () => (completeLogPage([], 99999999))),
}));

vi.mock("../../lib/chain-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/chain-registry")>()),
  getChainRpc: vi.fn(),
}));

function baseChainRpcConfig(): ChainRpcConfig {
  return {
    chainId: "base", chainName: "Base", type: "evm", explorerUrl: "https://basescan.org",
    endpoints: [{ url: "https://base-rpc.example", operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full" }],
  };
}

vi.mock("../../lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/db")>()),
  batchExecute: vi.fn(async (_db, stmts: D1PreparedStatement[]) => stmts.length),
}));

import { compactCronMetadataForPersistence, getCronMetadataBudgetBytes } from "../../lib/cron-metadata-persistence";
import { syncBlacklist, type SyncBlacklistOptions } from "../sync-blacklist";
import { fetchEvmLogsForTopicWithCompleteness, getEvmBlockNumber } from "../../lib/evm-logs";
import type { EtherscanLogEntry, EvmLogFetchResult } from "../../lib/evm-logs";
import { batchExecute } from "../../lib/db";
import { fetchAlchemyLogs, getAlchemyBlockNumber, resolveBlockTimestamps } from "../../lib/alchemy-logs";
import { getChainRpc, type ChainRpcConfig } from "../../lib/chain-registry";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS, blockedEtherscanFetch } from "../blacklist/config-scan";
import { backfillAmounts } from "../../lib/blacklist/amount-recovery";
import { insertBlacklistRows } from "../blacklist/persistence";
import { makePendingBlacklistRow } from "../blacklist/__tests__/balance.test-support";
import { backfillTronBlacklistAmounts } from "../../lib/blacklist/tron-amount-recovery";
import { resolveTronBlacklistOrder } from "../../lib/blacklist/tron-order-recovery";
import * as tronReplayProvider from "../../lib/blacklist/tron-replay-provider";
import { invalidateBlacklistDerivedCaches } from "../../lib/blacklist-cache-invalidation";
import { materializeBlacklistGapMetrics } from "../../lib/blacklist-gaps";
import { handleBlacklistSummary, materializeBlacklistSummarySnapshot } from "../../lib/blacklist-summary-service";
import {
  BLACKLIST_EVENT_COVERAGE_KEY,
  BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
} from "../../lib/blacklist-cache-keys";

const mEvmLogs = vi.mocked(fetchEvmLogsForTopicWithCompleteness), mAlchemyLogs = vi.mocked(fetchAlchemyLogs);
const mBackfill = vi.mocked(backfillAmounts), mTronBackfill = vi.mocked(backfillTronBlacklistAmounts), mTronOrder = vi.mocked(resolveTronBlacklistOrder);
const mRpcHead = vi.mocked(getAlchemyBlockNumber), mTimestamps = vi.mocked(resolveBlockTimestamps);
const nowSec = () => Math.floor(Date.now() / 1000);
const setClock = (time: string) => vi.setSystemTime(new Date(`2025-06-15T${time}Z`));

function completeLogPage<T>(logs: T[], scannedToBlock: number) {
  return { logs, complete: true, scannedToBlock, calls: 1, maxDepth: 0 };
}

const BLACKLISTED_TOPIC = CONTRACT_CONFIGS[0].events[0].topicHash;
const UNBLACKLISTED_TOPIC = "0x117e3210bb9aa7d9baff172026820255c6f6c30ba8999d1c2fd88e2848137c4e";
const TOPIC_USER = "0x000000000000000000000000abcdef1234567890abcdef1234567890abcdef12";
const ETH_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ETH_KEY = `ethereum-${ETH_USDC}`, BASE_KEY = `base-${BASE_USDC}`;

const mockD1 = createMockD1Preset([
  { match: "blacklist-summary-fence-capture", rows: [], first: { generation: null, summaryValue: null, rollbackValue: null, rollbackUpdatedAt: null } },
  { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null },
  { match: "SELECT value FROM cache WHERE key = ?", rows: [], first: null },
  { match: "FROM blacklist_reconciliation_runs", rows: [], first: null },
  ...[
    "blacklist:decode-retry:", "INSERT INTO cache", "DELETE FROM cache WHERE key = ?",
    "FROM blacklist_current_balances", "INSERT INTO blacklist_current_balances", "UPDATE blacklist_current_balances",
    "DELETE FROM blacklist_current_balances", "FROM blacklist_amount_repair_queue", "blacklist-amount-repair-queue-",
    "blacklist-amount-recovery-evm-candidates", "blacklist-tron-replay-candidates", "UPDATE blacklist_events",
    "INSERT OR IGNORE INTO blacklist_events", "blacklist-summary-snapshot-write",
  ].map(match => ({ match, rows: [] })),
  { match: "blacklist-gap-metrics-cache-write", rows: [], runMeta: { changes: 1 } },
]);

const testChainRpcs = new Map<string, ChainRpcConfig>([["base", baseChainRpcConfig()]]);

function buildTestOpts(overrides: Partial<SyncBlacklistOptions> = {}): SyncBlacklistOptions {
  return {
    db: makeDb(), etherscanApiKey: "etherscan-key", trongridApiKey: "tron-key",
    drpcApiKey: null, chainRpcs: testChainRpcs, shardCount: 1, ...overrides,
  };
}

function makeDb(syncStateRows: Record<string, unknown>[] = [], tables: Parameters<typeof mockD1>[0] = []) {
  return mockD1([
    ...tables,
    { match: "blacklist-gap-aggregate", rows: [], first: {
      total: 0, missing: null, missing_recent: null, oldest_gap_age_sec: null,
      never_attempted: null, repeated_failures: null, unrecoverable: null,
    } },
    { match: "blacklist-summary-public-aggregate", rows: [], first: {
      total: 0, max_ts: null, recent_30d: null, recent_24h: null, freeze_24h: null,
      freeze_7d: null, freeze_usd_24h: null, freeze_usd_7d: null, freeze_known_24h: null, freeze_known_7d: null,
    } },
    { match: "blacklist-summary-latest-event-type-history", rows: [] },
    { match: "blacklist_sync_state", rows: syncStateRows },
    { match: "blacklist_events", rows: [] },
  ]);
}

type ConfigRow = (config: (typeof CONTRACT_CONFIGS)[number], index: number) => Record<string, unknown>;
const makeStateDb = (row: ConfigRow, tables?: Parameters<typeof makeDb>[1]) =>
  makeDb(CONTRACT_CONFIGS.map((c, i) => ({ config_key: c.configKey, attempt_generation: 1, ...row(c, i) })), tables);

function openCircuitDb(circuitKey: string, openedAt: number) {
  return mockD1([
    matchCacheLookup([{
      key: circuitKey, updated_at: openedAt,
      value: JSON.stringify({ state: "open", consecutiveFailures: 3, lastFailureAt: openedAt, lastSuccessAt: null, openedAt }),
    }], { matchBinds: [circuitKey] }),
    { match: "blacklist_sync_state", rows: [] },
    { match: "blacklist_events", rows: [] },
  ]);
}

async function runSync(overrides: Partial<SyncBlacklistOptions> = {}) {
  const result = await syncBlacklist(buildTestOpts(overrides));
  return { result, meta: JSON.parse(result.metadata) };
}

async function settle<T>(run: Promise<T>) {
  await vi.runAllTimersAsync();
  return run;
}

async function expectRun(status: string, meta: Record<string, unknown>, overrides?: Partial<SyncBlacklistOptions>) {
  expect(await runSync(overrides)).toMatchObject({ result: { status }, meta });
}

const useActualBatchExecute = async () =>
  vi.mocked(batchExecute).mockImplementation((await vi.importActual<typeof import("../../lib/db")>("../../lib/db")).batchExecute);
const serveRpc = (...ids: string[]) =>
  vi.mocked(getChainRpc).mockImplementation((_rpcs, id) => ids.includes(id) ? { ...baseChainRpcConfig(), chainId: id } : undefined);
const D1_WINDOW_ERROR = "D1 DB is overloaded: consumed within a 10 second window";

const called = (fetchMock: ReturnType<typeof installFetch>, url: string) => fetchMock.mock.calls.some(([u]) => String(u).includes(url));
const ran = (db: ReturnType<typeof makeDb>, sql: string) => db.getHistory().find((e) => e.sql.includes(sql));

function findStateFinalization(db: ReturnType<typeof makeDb>, configKey: string) {
  return db.getHistory().find((e) => e.sql.includes("blacklist-state-finalize") && e.binds[16] === configKey);
}

const completeEtherscanLogs = (logs: EtherscanLogEntry[] = []): EvmLogFetchResult => (completeLogPage(logs, 99999999));
const failedEtherscanLogs = (): EvmLogFetchResult => ({
  logs: [], complete: false, scannedToBlock: -1, calls: 1, maxDepth: 0, failureReason: "test-failure",
});

function makeEvmLog(overrides: Partial<EtherscanLogEntry> = {}): EtherscanLogEntry {
  return {
    address: ETH_USDC, topics: [BLACKLISTED_TOPIC, TOPIC_USER], data: "0x",
    blockNumber: "0x1312d00", timeStamp: "0x6670a780", transactionHash: "0x" + "ab".repeat(32), logIndex: "0x0",
    ...overrides,
  };
}

function makeAlchemyLog() {
  return {
    address: BASE_USDC, topics: [BLACKLISTED_TOPIC, TOPIC_USER], data: "0x",
    blockNumber: "0x1312d00", transactionHash: "0x" + "ba".repeat(32),
    transactionIndex: "0x0", blockHash: "0x" + "11".repeat(32), logIndex: "0x0", removed: false,
  };
}

function makeTronEventResponse(txByte: string, user: string) {
  return jsonResp({
    success: true,
    data: [{
      block_number: 50000000, block_timestamp: 1718650752000, transaction_id: txByte.repeat(32),
      event_index: 0, event_name: "AddedBlackList", result: { _user: user },
    }],
    meta: {},
  });
}

describe("syncBlacklist", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setClock("12:00:00");
    vi.clearAllMocks();
    installFetch();
    vi.mocked(batchExecute).mockImplementation(async (_db, stmts) => stmts.length);
    mEvmLogs.mockResolvedValue(completeEtherscanLogs());
    vi.mocked(getEvmBlockNumber).mockResolvedValue(20010000);
    mAlchemyLogs.mockResolvedValue(completeLogPage([], 20000000));
    mRpcHead.mockResolvedValue(20000450);
    mTimestamps.mockResolvedValue(new Map());
    serveRpc("base");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    sqliteFixtures.closeAll();
  });

  it.each(["scan", "gaps", "own", "foreign-before", "foreign-after", "crash"])(
    "fences producer publication across %s interleaving in SQLite", async (phase) => {
      const { sqlite, db } = sqliteFixtures.open();
      sqlite.function("unixepoch", nowSec);
      const now = nowSec();
      const actualGaps = await vi.importActual<typeof import("../../lib/blacklist-gaps")>("../../lib/blacklist-gaps");
      const actualOrder = await vi.importActual<typeof TronOrderRecoveryModule>("../../lib/blacklist/tron-order-recovery");
      await useActualBatchExecute();
      installFetch(async () => new Response(JSON.stringify({ success: true, data: [] })));
      await materializeBlacklistSummarySnapshot(db, now, now);
      const invalidate = vi.fn(() => invalidateBlacklistDerivedCaches(db));
      const stored = () => sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY);
      const retained = stored();
      expect(retained).toBeDefined();
      if (!["scan", "gaps"].includes(phase)) {
        const insert = sqlite.prepare(`INSERT INTO blacklist_events
          (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
           timestamp, config_key, amount_status, explorer_tx_url, explorer_address_url)
          VALUES (?, 'USDT', 'tron', 'Tron', ?, '0x00000000000000000000000000000000000000ab', ?, 1, ?, ?,
            'permanently_unavailable', '', '')`);
        for (const [index, event] of ["blacklist", "unblacklist"].entries()) {
          insert.run(`order-${index}`, event, String(index).repeat(64), now - 3600, CONTRACT_CONFIGS[2].configKey);
        }
        vi.spyOn(tronReplayProvider, "fetchTronBlockTransactionPositions").mockResolvedValue({
          timestamp: now - 3600, positions: new Map([["0".repeat(64), 0], ["1".repeat(64), 1]]),
        });
      }
      if (phase === "scan") {
        mEvmLogs.mockImplementationOnce(async () => {
          await invalidate();
          return completeEtherscanLogs();
        });
      }
      if (phase === "gaps" || phase === "crash") {
        vi.mocked(materializeBlacklistGapMetrics).mockImplementationOnce(async (...args) => {
          if (phase === "crash") throw new Error("producer stopped after repair rotation");
          const result = await actualGaps.materializeBlacklistGapMetrics(...args);
          await invalidate();
          return result;
        });
      }
      mTronOrder.mockImplementationOnce(async (...args) => {
        if (phase === "foreign-before") await invalidate();
        const result = await actualOrder.resolveTronBlacklistOrder(...args);
        if (phase === "foreign-after") await invalidate();
        return result;
      });
      const { result, meta } = await runSync({ db });
      expect(invalidate).toHaveBeenCalledTimes(phase === "own" || phase === "crash" ? 0 : 1);
      if (phase === "own" || phase === "crash") {
        expect(meta.tronOrderPositionsResolved).toBe(2);
        expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'blacklist:derived-generation'").get()).toBeDefined();
        expect(sqlite.prepare("SELECT transaction_index FROM blacklist_events ORDER BY id").all())
          .toEqual([{ transaction_index: 0 }, { transaction_index: 1 }]);
        expect(meta.producerSummarySnapshot).toBe(phase === "own");
        if (phase === "crash") {
          expect(stored()).toEqual(retained);
          expect((await handleBlacklistSummary(db)).status).toBe(200);
          expect(stored()).not.toEqual(retained);
        }
      } else {
        expect(meta).toMatchObject({ producerSummarySnapshot: false, producerSnapshotReason: "superseded", reason: "superseded" });
        expect(result.status).toBe("degraded");
        expect(stored()).toEqual(retained);
      }
    },
  );

  it("handles normal writes, duplicate skips, scan exceptions, chain error isolation, and open circuits", async () => {
    mEvmLogs.mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog()]));
    const norm = await runSync();
    expect(norm.result.itemCount).toBe(1);
    expect(norm.meta).toMatchObject({ apiErrors: 0, rowsWritten: 1, eventsFetched: 1, currentBalanceCacheSkippedDueBudget: 0, currentBalanceCacheBudgetExhausted: false });
    expect(norm.meta).not.toHaveProperty("currentBalanceCacheDeleted");
    expect(norm.meta).not.toHaveProperty("tronLedgerUpdated");
    expect(batchExecute).toHaveBeenCalled();

    const dupDb = mockD1([
      { match: "blacklist_sync_state", rows: [] },
      { match: "SELECT id FROM blacklist_events WHERE id IN", rows: [{ id: `ethereum-0x${"de".repeat(32)}-0x0` }] },
      { match: "blacklist_events", rows: [] },
    ]);
    mEvmLogs.mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog({ transactionHash: "0x" + "de".repeat(32) })]));
    const dup = await runSync({ db: dupDb });
    expect([dup.result.itemCount, dup.meta.rowsWritten, dup.meta.eventsFetched, dup.meta.enrichAttempted, dup.meta.currentBalanceCacheUpdated]).toEqual([0, 0, 1, 0, 0]);

    mEvmLogs.mockRejectedValueOnce(new TypeError("explorer down"));
    expect((await runSync()).meta).toMatchObject({ apiErrors: 1, apiErrorClasses: { TypeError: 1 } });

    mEvmLogs.mockResolvedValueOnce(failedEtherscanLogs());
    const isoFetch = installFetch(async ({ url: s }) => {
      if (s.includes("trongrid.io/v1/contracts") && s.includes("event_name=AddedBlackList")) return makeTronEventResponse("ab", "0x" + "de".repeat(20));
      if (s.includes("trongrid.io/v1/contracts")) return emptyTronResponse();
      return s.includes("etherscan.io") ? jsonResp({ result: "0x1312d00" }) : jsonResp({ success: true, data: [{ trc20: [] }] });
    });
    const iso = await runSync();
    expect([iso.result.itemCount, iso.meta.apiErrors, called(isoFetch, "trongrid.io")]).toEqual([1, 1, true]);

    vi.clearAllMocks();
    mAlchemyLogs.mockResolvedValue(completeLogPage([], 20000000));
    mRpcHead.mockResolvedValue(20000450);
    const ethOpen = openCircuitDb("circuit:etherscan", nowSec());
    const ethFetch = installFetch(async ({ url: s }) => {
      return s.includes("trongrid.io/v1/contracts") && s.includes("event_name=AddedBlackList")
        ? makeTronEventResponse("cd", "0x00000000000000000000000000000000000000cd") : emptyTronResponse();
    });
    const ethRes = await runSync({ db: ethOpen });
    expect([ethRes.result.status, ethRes.result.itemCount, ethRes.meta.etherscanCircuitSkips > 0, called(ethFetch, "trongrid.io")]).toEqual(["degraded", 1, true, true]);
    expect(fetchEvmLogsForTopicWithCompleteness).not.toHaveBeenCalled();
    expect(fetchAlchemyLogs).toHaveBeenCalled();

    const tronOpen = openCircuitDb("circuit:trongrid", nowSec());
    const tronFetch = installFetch();
    const tronRes = await runSync({ db: tronOpen });
    expect(tronRes.result.status).toBe("degraded");
    expect(tronRes.meta.tronGridCircuitSkips).toBeGreaterThan(0);
    expect(tronRes.meta).toMatchObject({ tronAmountRepairOutcome: "skipped", tronAmountRepairReason: "provider-circuit-open", tronOrderOutcome: "skipped", tronAmountRepairAttempted: null, tronAmountRepairLimit: null, tronOrderBlocksAttempted: null });
    expect(ran(tronOpen, "blacklist-tron-replay-candidates")).toBeUndefined();
    expect(called(tronFetch, "trongrid.io/v1/contracts")).toBe(false);
  });

  it("preserves destroy attempts while Etherscan is open and still scans balance debt", async () => {
    const { sqlite } = sqliteFixtures.open();
    const reads: string[] = [];
    const db = createSqliteD1(sqlite, { onAll: (sql) => reads.push(sql) });
    await useActualBatchExecute();
    const now = nowSec();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('circuit:etherscan', ?, ?)")
      .run(JSON.stringify({ state: "open", consecutiveFailures: 3, lastFailureAt: now, lastSuccessAt: null, openedAt: now }), now);
    await insertBlacklistRows(db, [
      makePendingBlacklistRow({ id: "pending", event_type: "destroy" }),
      makePendingBlacklistRow({ id: "legacy", event_type: "destroy", amount_source: "derived",
        amount_native: 0, amount_status: "resolved", amount_attempt_count: 2 }),
    ]);
    const { meta } = await runSync({ db });
    expect(mBackfill).toHaveBeenCalledWith(db, null, blockedEtherscanFetch, expect.anything(), undefined,
      expect.objectContaining({ explorerAllowed: false }));
    expect(meta).toMatchObject({ amountRepairOutcome: "partial", amountRepairReason: "provider-circuit-open", amountRepairAttempted: 0,
      currentBalanceDebtOutcome: "ok", currentBalanceDebtPending: 0, currentBalanceDebtDrained: 0, currentBalanceDebtOldestAgeSec: null,
      currentBalanceDebtCaptureLimit: 72, currentBalanceDebtWarning: null });
    expect(reads.some((sql) => sql.includes("FROM cache AS debt"))).toBe(true);
    expect(sqlite.prepare("SELECT id, amount_attempt_count, amount_status FROM blacklist_events ORDER BY id").all()).toEqual([
      { id: "legacy", amount_attempt_count: 2, amount_status: "resolved" },
      { id: "pending", amount_attempt_count: 0, amount_status: "recoverable_pending" },
    ]);
  });

  it("keeps a historical Tron event unresolved after refreshing its current balance", async () => {
    const { sqlite } = sqliteFixtures.open();
    const history: string[] = [];
    const db = createSqliteD1(sqlite, { onRun: (sql) => history.push(sql), onAll: (sql) => history.push(sql) });
    await useActualBatchExecute();

    installFetch(async ({ url: urlStr }) => {
      if (urlStr.includes("trongrid.io/v1/contracts") && urlStr.includes("event_name=AddedBlackList")) {
        return makeTronEventResponse("ef", "0x00000000000000000000000000000000000000ab");
      }
      if (urlStr.includes("api.trongrid.io/jsonrpc")) {
        return jsonResp({ jsonrpc: "2.0", id: 1, result: "0x00000000000000000000000000000000000000000000000000000000000f4240" });
      }
      if (urlStr.includes("/walletsolidity/")) return new Response(null, { status: 400 });
      return emptyTronResponse();
    });
    await syncBlacklist(buildTestOpts({ db }));

    expect(history.findIndex((sql) => sql.includes("INSERT INTO blacklist_current_balances"))).toBeGreaterThanOrEqual(0);
    expect(sqlite.prepare("SELECT amount_native, amount_usd_at_event, amount_source, amount_status FROM blacklist_events WHERE tx_hash = ?").all("ef".repeat(32))).toEqual([{
      amount_native: null, amount_usd_at_event: null, amount_source: "unavailable", amount_status: "provider_failed",
    }]);
    expect(sqlite.prepare("SELECT amount_native, amount_usd FROM blacklist_current_balances WHERE chain_id = 'tron'").all()).toEqual([{
      amount_native: 1, amount_usd: 1,
    }]);
  });

  it.each([
    { error: "D1_ERROR: internal error; reference = transient", failures: 1, attempts: 2, recovers: true },
    { error: "D1_ERROR: internal error; reference = persistent", failures: 4, attempts: 4, recovers: false },
    { error: "D1_ERROR: no such table: cache", failures: 1, attempts: 1, recovers: false },
  ])("handles final decode diagnostics failure: $error", async ({ error, failures, attempts, recovers }) => {
    const diagnosticFixture = {
      match: "blacklist:decode-retry:",
      rows: [{ configKey: CONTRACT_CONFIGS[0].configKey, pending: 2, exhausted: 1 }],
      throwError: undefined as Error | undefined,
    };
    const db = makeDb([], [diagnosticFixture]);
    const prepare = db.prepare.bind(db);
    let diagnosticAttempts = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("blacklist:decode-retry:")) {
        diagnosticFixture.throwError = ++diagnosticAttempts <= failures ? new Error(error) : undefined;
      }
      return prepare(sql);
    });

    const outcome = await settle(syncBlacklist(buildTestOpts({ db })).then(
      (result) => ({ result, error: null }),
      (caught: unknown) => ({ result: null, error: caught }),
    ));
    if (recovers) {
      expect(outcome.error).toBeNull();
      expect(outcome.result?.status).toBe("ok");
      expect(JSON.parse(outcome.result!.metadata)).toMatchObject({
        configsSucceeded: CONTRACT_CONFIGS.length, decodeRetryCounts: { [CONTRACT_CONFIGS[0].configKey]: 2 },
        decodeQuarantineCounts: { [CONTRACT_CONFIGS[0].configKey]: 1 },
      });
    } else {
      expect(outcome.result).toBeNull();
      expect(outcome.error).toEqual(new Error(error));
    }
    expect(diagnosticAttempts).toBe(attempts);
  });

  it("returns zero events when all APIs return empty", async () => {
    const db = makeStateDb(() => ({ last_block: 0, cursor_value: 0, last_succeeded_at: nowSec() - 60 }));
    const { result, meta } = await runSync({ db });

    expect(result.itemCount).toBe(0);
    expect(meta).toMatchObject({
      apiErrors: 0, rowsWritten: 0, eventsFetched: 0, producerGapMetricSnapshots: 2, producerSummarySnapshot: true,
    });
    expect(ran(db, "blacklist-summary-snapshot-write")).toBeDefined();
  });

  it.each([
    { lag: 52, expectedStatus: "ok" },
    { lag: BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS, expectedStatus: "ok" },
    { lag: BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS + 1, expectedStatus: "degraded" },
  ])("uses the measured lag tolerance for run status ($lag blocks)", async ({ lag, expectedStatus }) => {
    const priorSuccess = nowSec() - 3600;
    const db = makeStateDb((c) => {
      const cursor = c.chain.chainId === "base" ? 19_950_000 - lag : 0;
      return { last_block: cursor, cursor_value: cursor, last_succeeded_at: priorSuccess };
    });
    mAlchemyLogs.mockResolvedValueOnce(completeLogPage([], 20_000_000 - lag));
    const { result, meta } = await runSync({ db });

    expect(result.status).toBe(expectedStatus);
    expect(meta).toMatchObject({
      coverageLagToleranceBlocks: BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS,
      coverageFailures: expectedStatus === "ok" ? 0 : 1,
      coverageLaggingWithinTolerance: expectedStatus === "ok" ? 1 : 0,
      oldestConfigSuccessAt: priorSuccess,
    });
    expect(meta.coverageFailureConfigs).toEqual([expect.objectContaining({ lag, samples: ["behind-safe-head"] })]);
  });

  it.each([
    { complete: true, previouslySucceeded: true },
    { complete: false, previouslySucceeded: true },
    { complete: true, previouslySucceeded: false },
  ])("refreshes observed summaries during degraded RPC coverage $complete/$previouslySucceeded without renewing freshness", async ({ complete, previouslySucceeded }) => {
    const now = nowSec();
    const priorSuccess = previouslySucceeded ? now - 2 * 86400 : null;
    const db = makeStateDb(() => ({ last_block: 0, cursor_value: 0, last_succeeded_at: priorSuccess }));
    mAlchemyLogs.mockResolvedValueOnce({ logs: [], complete, scannedToBlock: 19_960_000, calls: 9, maxDepth: 3 });
    const { result, meta } = await runSync({ db });

    expect(result.status).toBe("degraded");
    const expectedClock = previouslySucceeded ? priorSuccess : now;
    const expectedOnboarding = previouslySucceeded ? 0 : 1;
    expect(meta).toMatchObject({
      configsSucceeded: CONTRACT_CONFIGS.length - 1, oldestConfigSuccessAt: expectedClock,
      onboardingConfigCount: expectedOnboarding,
      producerSnapshotSkipped: false, producerSummarySnapshot: true,
      producerGapMetricSnapshots: 2,
    });
    const write = ran(db, "blacklist-summary-snapshot-write");
    expect(write).toBeDefined();
    expect(JSON.parse(String(write!.binds[1]))).toMatchObject({
      materializedAt: now, freshnessTs: expectedClock, freshnessStatus: "ok",
      payload: { refresh: { observedAt: now, onboardingConfigCount: expectedOnboarding, behindConfigs: [expect.objectContaining({ lastSucceededAt: priorSuccess })] } },
    });
    expect(write!.binds[2]).toBe(now);
  });

  it("defers Base captures at its share and finishes Ethereum", async () => {
    mAlchemyLogs.mockImplementationOnce(async (_r, _a, _t, _f, to, b) => {
      b.count = b.limit;
      return completeLogPage([makeAlchemyLog()], to);
    });
    mTimestamps.mockResolvedValueOnce(new Map([[20_000_000, 1718650752]]));
    await expectRun("ok", { configsSucceeded: 3, scanSubrequestBudgetReached: false, currentBalanceCacheDeferredToDebt: 1,
      currentBalanceCacheBudgetExhausted: false, currentBalanceCacheSkippedDueBudget: 0, runtimeBudgetReached: false });
  });

  it("handles runtime tail budgets, EVM repair tail caps, and one-contract budget exhaustion", async () => {
    installFetch(async () => { setClock("12:09:30"); return emptyTronResponse(); });
    const stopDb = makeDb(), stop = await runSync({ db: stopDb });
    expect([stop.result.status, stop.meta.contractsSkipped > 0, !!ran(stopDb, "blacklist-summary-snapshot-write")]).toEqual(["degraded", true, true]);
    expect(stop.meta).toMatchObject({ runtimeBudgetReached: true, producerSnapshotSkipped: false, producerSnapshotAttempts: 1 });

    setClock("12:00:00");
    mTronOrder.mockClear(); mTronBackfill.mockClear();
    const startedAt = Date.now(), longDb = makeDb();
    mBackfill.mockImplementationOnce(async (_db, _key, _limiter, budget, _signal, options) => {
      expect([budget.deadlineMs, options?.attemptDeadlineMs]).toEqual([startedAt + 645_000, startedAt + 590_000]);
      vi.setSystemTime(options!.attemptDeadlineMs!);
      return { runtimeBudgetReached: false, repairWindowExhausted: true, attempted: 400, resolved: 400, retried: 0, unrecoverable: 0 };
    });
    mTronOrder.mockImplementationOnce(async () => { vi.setSystemTime(Date.now() + 10_000); return { blocksAttempted: 1, positionsResolved: 2, blocksDeferred: 0 }; });
    mTronBackfill.mockImplementationOnce(async () => { vi.setSystemTime(Date.now() + 10_000); return { runtimeBudgetReached: false, attempted: 0, resolved: 0, retried: 0, parked: 0, unrecoverable: 0, limit: 24 }; });
    installFetch();
    const longRes = await runSync({ db: longDb });
    expect(longRes.result.status).toBe("ok");
    expect(longRes.meta).toMatchObject({ runtimeBudgetReached: false, amountRepairOutcome: "partial", amountRepairReason: "maintenance-tail-reserved", amountRepairAttempted: 400, tronOrderOutcome: "ok", tronAmountRepairOutcome: "ok", producerSnapshotSkipped: false, producerSnapshotWindowUnavailable: false, producerSummarySnapshot: true, producerGapMetricSnapshots: 2 });
    expect([mTronOrder.mock.calls.length, mTronBackfill.mock.calls.length, !!ran(longDb, "FROM cache AS debt")]).toEqual([1, 1, true]);

    setClock("12:00:00");
    mBackfill.mockClear();
    const tailDb = mockD1([
      { match: "blacklist_sync_state", rows: [] },
      { match: "blacklist-amount-recovery-evm-candidates", rows: [{ id: "repair-row-1", chain_id: "ethereum", event_type: "blacklist", address: "0x1111111111111111111111111111111111111111", block_number: 100, stablecoin: "USDC", tx_hash: "0xrepair", config_key: null, contract_address: null, amount_attempt_count: 0, amount_last_attempted_at: null, amount_last_error_class: null, amount_last_provider: null, amount_source: "unavailable", queue_attempt_count: 0 }] },
      { match: "blacklist_events", rows: [] },
    ]);
    mAlchemyLogs.mockImplementationOnce(async () => { setClock("12:10:05"); return completeLogPage([], 20000000); });
    installFetch(async () => jsonResp({ result: "0x0000000000000000000000000000000000000000000000000000000000989680" }));
    const tailRes = await runSync({ db: tailDb });
    expect([tailRes.result.status, ran(tailDb, "blacklist-amount-recovery-evm-candidates"), mBackfill.mock.calls[0][5]?.maxRows]).toEqual(["degraded", undefined, 10]);
    expect(tailRes.meta).toMatchObject({ runtimeBudgetReached: true, amountRepairTailWindowUsed: true, amountRepairTailLimit: 10, amountRepairAttempted: 0, amountRepairResolved: 0, amountRepairRetried: 0, amountRepairOutcome: "partial", amountRepairReason: "maintenance-tail-reserved", maintenanceRuntimeBudgetMs: 645_000 });

    setClock("12:00:00");
    const oneDb = makeDb();
    mAlchemyLogs.mockImplementationOnce(async () => { setClock("12:07:30"); return completeLogPage([], 20000000); });
    installFetch();
    const oneRes = await runSync({ db: oneDb });
    expect([oneRes.result.status, !!ran(oneDb, "blacklist-summary-snapshot-write")]).toEqual(["degraded", true]);
    expect(oneRes.meta).toMatchObject({ runtimeBudgetReached: true, contractsSkipped: 1, incompleteRuntimeConfigs: 0, subrequestBudgetReached: false, producerSnapshotWindowUnavailable: false, producerSnapshotSkipped: false });
  });

  it.each([[470, 1], [495, 4]])("starts repair by 500 s when the scan ends at %i s and D1 refuses the queue %i times", async (scanEnd, refusals) => {
    const startedAt = Date.now();
    let enqueues = 0, repair: number[] = [];
    const db = makeDb([], [
      { match: "repair-queue-enqueue", rows: [], get throwError() { if (enqueues++ < refusals) throw new Error(D1_WINDOW_ERROR); return undefined; } },
      { match: "recovery-evm-candidates", get rows() { repair = [enqueues, Date.now()]; return []; } },
    ]);
    mAlchemyLogs.mockImplementationOnce(async () => { vi.setSystemTime(startedAt + scanEnd * 1000); return completeLogPage([], 20000000); });
    await settle(runSync({ db }));
    // The refresh that succeeded is not repeated.
    expect([repair[0], repair[1]! <= startedAt + 500_000]).toEqual([refusals + 1, true]);
  });

  it.each([["runtime-budget", 460, "incomplete"], ["provider-error", 0, "provider_error"]] as const)(
    "ends a stalled RPC log read as %s when it starts at %i s", async (_reason, sentAt, outcome) => {
      const startedAt = Date.now();
      const db = makeStateDb((_c, i) => ({ last_block: 100, last_attempted_at: i === 0 ? 1 : 2 }));
      vi.mocked(getEvmBlockNumber).mockResolvedValueOnce(null);
      serveRpc("base", "ethereum");
      mRpcHead.mockImplementationOnce(async () => {
        vi.setSystemTime(startedAt + sentAt * 1000);
        return 20_000_450;
      });
      mAlchemyLogs.mockImplementationOnce((await vi.importActual<typeof AlchemyLogsModule>("../../lib/alchemy-logs")).fetchAlchemyLogs);
      installFetch(({ url }) => url.includes("base-rpc") ? { stall: true } : emptyTronResponse());
      const { meta } = await settle(runSync({ db }));
      const timedOut = sentAt === 0;
      expect(meta).toMatchObject({ apiErrors: timedOut ? 1 : 0, runtimeBudgetReached: !timedOut });
      expect(meta.apiErrorClasses).toEqual(timedOut ? { "provider-error": 1 } : {});
      const { binds } = findStateFinalization(db, CONTRACT_CONFIGS[0].configKey)!;
      expect([binds[0], binds[11]]).toEqual([100, outcome]);
      expect(db.getHistory().some((e) => e.sql.includes("INSERT INTO cache") && e.binds.includes("circuit:etherscan"))).toBe(true);
    },
  );

  it.each([["Tron", 2], ["Base", 1]] as const)("ends a late %s balance capture at the scan deadline and repairs by 500 s", async (_chain, index) => {
    const startedAt = Date.now(), elapsed = () => Date.now() - startedAt;
    let captures = 0, finalizedAt = 0, repairAt = 0;
    const db = makeStateDb((_c, i) => ({ last_block: 19_950_000, last_attempted_at: i === index ? 1 : 2 }), [
      { match: "blacklist-state-finalize", rows: [], get throwError() {
        if (elapsed() < 470_000 || finalizedAt) return undefined;
        finalizedAt = elapsed();
        vi.setSystemTime(startedAt + 492_000);
        throw new Error(D1_WINDOW_ERROR);
      } },
      { match: "recovery-evm-candidates", get rows() { repairAt = elapsed(); return []; } },
    ]);
    mAlchemyLogs.mockImplementation(async () => {
      vi.setSystemTime(startedAt + 465_000);
      return completeLogPage([makeAlchemyLog()], 20_000_000);
    });
    mTimestamps.mockResolvedValue(new Map([[20_000_000, 1718650752]]));
    installFetch(async (request) => {
      if (request.url.includes("event_name=AddedBlackList")) {
        vi.setSystemTime(startedAt + 465_000);
        return makeTronEventResponse("ab", "0x" + "de".repeat(20));
      }
      if (!(await request.text()).includes('"latest"')) return emptyTronResponse();
      captures++;
      return { stall: true };
    });
    const { meta } = await settle(runSync({ db }));
    expect([captures, finalizedAt, repairAt >= 492_000 && repairAt <= 500_000]).toEqual([1, 470_000, true]);
    expect(meta).toMatchObject({ currentBalanceCacheBudgetExhausted: true, currentBalanceCacheSkippedDueBudget: 1, currentBalanceCacheFailed: 0 });
    expect(ran(db, "INSERT INTO blacklist_current_balances")).toBeUndefined();
    expect(db.getHistory().some((e) => e.sql.startsWith("DELETE FROM cache") && String(e.binds[0]).includes("debt"))).toBe(false);
  });

  it.each([
    ["blacklist-gap-metrics-cache-write", "materializeBlacklistGapMetrics", 0, undefined],
    ["blacklist-summary-snapshot-write", "materializeBlacklistSummarySnapshot", 2, undefined],
    ...["once", "twice", "late"].map((mode) => ["blacklist-summary-per-coin-event-counts", "materializeBlacklistSummarySnapshot", 2, mode] as const),
  ] as const)("retains bounded publication diagnostics for %s %s %s %s", async (match, operation, gaps, mode) => {
    const startedAt = Date.now();
    const retried = mode === "once" || mode === "twice";
    const error = mode ? D1_WINDOW_ERROR : "snapshot write failed".repeat(40);
    let reads = 0;
    const db = makeDb([], [{
      match, throwError: mode ? undefined : new Error(error),
      get rows() {
        if (++reads <= (mode === "twice" ? 2 : 1)) {
          if (mode === "late") vi.setSystemTime(Date.now() + 625_000);
          throw new Error(error);
        }
        return [];
      },
    }]);
    const onProgress = vi.fn();
    const { result, meta } = await settle(runSync({ db, onProgress }));
    if (mode === "late") expect(Date.now() - startedAt).toBeLessThan(635_000);
    if (mode === "once") {
      expect(result.status).toBe("ok");
      expect(meta.producerSummarySnapshot).toBe(true);
      // Neither the summary build nor the retry repeats the gap scan.
      expect(materializeBlacklistGapMetrics).toHaveBeenCalledTimes(1);
      expect(db.getHistory().filter((entry) => entry.sql.includes("blacklist-gap-aggregate"))).toHaveLength(1);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(10_000);
      expect(ran(db, "blacklist-summary-snapshot-write")?.binds[2]).toBe(startedAt / 1000);
    }
    expect(meta.producerSnapshotAttempts).toBe(retried ? 2 : 1);
    expect(reads).toBe(mode ? (retried ? 2 : 1) : 0);
    if (mode === "once") return;
    expect(result.status).toBe("degraded");
    expect(meta).toMatchObject({
      reason: "blacklist-snapshot-publication-failed", reasons: ["blacklist-snapshot-publication-failed"],
      producerSnapshotError: error.slice(0, 500), producerSnapshotErrorOperation: operation,
      producerGapMetricSnapshots: gaps, producerSummarySnapshot: false, producerSnapshotSkipped: false,
    });
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      stage: "producer-snapshots", message: "Failed to materialize blacklist producer snapshots",
      metadata: expect.objectContaining({ errorMessage: error.slice(0, 500) }),
    }));
  });

  it("reports empty repair ok, repair/order/replay throw attribution, circuit/budget/tail skips, and status priority", async () => {
    const ok = await runSync();
    expect([ok.result.status, ok.meta.reasons]).toEqual(["ok", undefined]);
    for (const p of ["amountRepair", "tronOrder", "tronAmountRepair"]) expect([ok.meta[`${p}Outcome`], ok.meta[`${p}Reason`]]).toEqual(["ok", null]);
    expect(ok.meta).toMatchObject({ amountRepairAttempted: 0, tronAmountRepairAttempted: 0, tronOrderBlocksAttempted: 0 });

    mBackfill.mockRejectedValueOnce(new Error("repair boom"));
    await expectRun("degraded", { reason: "blacklist-evm-amount-repair-failed", reasons: ["blacklist-evm-amount-repair-failed"], amountRepairOutcome: "failed", amountRepairAttempted: null, amountRepairResolved: null, tronAmountRepairOutcome: "ok" });

    mTronOrder.mockRejectedValueOnce(new Error("order boom"));
    mTronBackfill.mockClear();
    await expectRun("degraded", { reasons: ["blacklist-tron-order-repair-failed"], tronOrderOutcome: "failed", tronOrderBlocksAttempted: null, tronAmountRepairOutcome: "skipped", tronAmountRepairReason: "tron-order-repair-failed", tronAmountRepairAttempted: null });
    expect(backfillTronBlacklistAmounts).not.toHaveBeenCalled();

    mTronBackfill.mockRejectedValueOnce(new Error("replay boom"));
    await expectRun("degraded", { reasons: ["blacklist-tron-amount-repair-failed"], tronOrderOutcome: "ok", tronOrderBlocksAttempted: 0, tronAmountRepairOutcome: "failed", tronAmountRepairLimit: null });

    for (const pageCapReached of [false, true]) {
      mTronBackfill.mockResolvedValueOnce({ runtimeBudgetReached: !pageCapReached, pageCapReached, attempted: 2, resolved: 1, retried: 1, parked: 0, unrecoverable: 0, limit: 24 });
      const { result, meta } = await runSync();
      expect(result.status).toBe(pageCapReached ? "ok" : "degraded");
      expect(meta).toMatchObject({ tronAmountRepairOutcome: "partial", tronAmountRepairReason: pageCapReached ? "blacklist-tron-amount-repair-page-cap" : "blacklist-budget-exhausted", tronAmountRepairAttempted: 2, tronAmountRepairLimit: 24, producerSnapshotSkipped: false, producerSummarySnapshot: true });
      expect(meta.quality?.reason).toBe(pageCapReached ? meta.tronAmountRepairReason : undefined);
    }

    const mockRepair = (n: number, expectCount?: number) => mBackfill.mockImplementationOnce(async (_d, _k, _l, b) => {
      if (expectCount != null) expect([b.subrequestBudget.count, b.subrequestBudget.limit]).toEqual([expectCount, 2_600]);
      b.subrequestBudget.count += n;
      return { runtimeBudgetReached: false, attempted: n, resolved: n, retried: 0, unrecoverable: 0 };
    });
    mAlchemyLogs.mockImplementationOnce(async (_r, _a, _t, _f, to, b) => { b.count = b.limit; return completeLogPage([], to); });
    mockRepair(25, 2_000);
    await expectRun("degraded", { reason: "blacklist-budget-exhausted", contractsSkipped: 1, scanSubrequestBudgetLimit: 2_000, maintenanceSubrequestReserve: 1_000, scanSubrequestBudgetReached: true, subrequestBudgetReached: true, budgetUsed: 2_025, budgetLimit: 3_000, producerSnapshotSkipped: false, producerSummarySnapshot: true, amountRepairOutcome: "ok", amountRepairAttempted: 25, tronAmountRepairOutcome: "ok" },
      { db: makeStateDb(() => ({ last_succeeded_at: nowSec() })) });

    mEvmLogs.mockImplementationOnce(async (_i, _c, _t, _k, _f, to, _d, _l, b) => { b.count = 500; return completeLogPage([], to); });
    mockRepair(150);
    await expectRun("ok", { scanSubrequestBudgetReached: false, subrequestBudgetReached: false, budgetUsed: 650, budgetLimit: 3_000, amountRepairOutcome: "ok", producerSummarySnapshot: true });

    // Coverage publication spending the 3,000th subrequest (2,999 -> 3,000) preserves pre-publication admission and reports final exhaustion.
    const covNow = nowSec(), covPrior = covNow - 3600;
    const covDb = makeDb(CONTRACT_CONFIGS.map((c) => {
      const cur = c.chain.type === "tron" ? (covNow - 1800) * 1000 : c.chain.chainId === "base" ? 19_950_000 : 100;
      return { config_key: c.configKey, last_block: cur, cursor_value: cur, cursor_kind: c.chain.type === "tron" ? "tron_timestamp_ms" : "evm_block", attempt_generation: 1, last_attempted_at: covPrior, last_succeeded_at: covPrior };
    }));
    serveRpc("base", "ethereum");
    mTronOrder.mockImplementationOnce(async (_d, ctx) => {
      ctx.budget.count = 2_999;
      return { blocksAttempted: 0, positionsResolved: 0, blocksDeferred: 0 };
    });
    installFetch(async (req) => {
      if (req.url.includes("trongrid.io")) return emptyTronResponse();
      const body = await req.json() as { id: number };
      return jsonResp({ jsonrpc: "2.0", id: body.id, result: { number: "0x1312d00", hash: `0x${"11".repeat(32)}`, timestamp: `0x${(covNow - 100).toString(16)}` } });
    });
    try {
      await expectRun("ok", { scanSubrequestBudgetReached: false, subrequestBudgetReached: true, budgetUsed: 3_000, budgetLimit: 3_000, producerSnapshotSkipped: false, producerSummarySnapshot: true }, { db: covDb });
    } finally {
      serveRpc("base");
      installFetch();
    }

    mBackfill.mockClear();
    mEvmLogs.mockImplementationOnce(async (_i, _c, _t, _k, _f, to, _d, _l, b) => { b.count = 3_000; return completeLogPage([], to); });
    expect((await runSync()).meta).toMatchObject({ scanSubrequestBudgetReached: true, subrequestBudgetReached: true, producerSnapshotSkipped: true, tronAmountRepairOutcome: "skipped", tronAmountRepairReason: "subrequest-budget-exhausted", amountRepairOutcome: "skipped", amountRepairReason: "subrequest-budget-exhausted", amountRepairAttempted: null });
    expect(backfillAmounts).not.toHaveBeenCalled();

    const startedAt = Date.now();
    mEvmLogs.mockImplementationOnce(async () => { vi.setSystemTime(startedAt + 650_000); return completeEtherscanLogs(); });
    const tailDb = makeDb();
    expect((await runSync({ db: tailDb })).meta).toMatchObject({ amountRepairOutcome: "skipped", amountRepairReason: "maintenance-budget-exhausted", amountRepairAttempted: null });
    expect(backfillAmounts).not.toHaveBeenCalled();
    expect(ran(tailDb, "blacklist-amount-repair-queue-enqueue")).toBeDefined();

    setClock("12:00:00");
    const debtDb = makeDb([], [{ match: "FROM cache AS debt", rows: [], throwError: new Error("D1_ERROR: internal error; reference = overloaded") }]);
    mEvmLogs.mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog()]));
    const publishedAt = nowSec();
    const debt = await settle(runSync({ db: debtDb }));
    expect([debt.result.status, debt.result.itemCount]).toEqual(["degraded", 1]);
    expect(debt.meta.reasons).toContain("blacklist-current-balance-debt-repair-failed");
    expect(debt.meta).toMatchObject({ reason: "blacklist-current-balance-debt-repair-failed", currentBalanceDebtOutcome: "failed", currentBalanceDebtReason: "repair-threw", configsAttempted: CONTRACT_CONFIGS.length, configsSucceeded: CONTRACT_CONFIGS.length, rowsWritten: 1, outputPublishedAt: publishedAt });

    const multiDb = makeDb([], [{ match: "blacklist-summary-snapshot-write", rows: [], throwError: new Error("snapshot write failed") }]);
    mEvmLogs.mockRejectedValueOnce(new TypeError("explorer down"));
    mBackfill.mockRejectedValueOnce(new Error("repair boom"));
    mTronBackfill.mockRejectedValueOnce(new Error("replay boom"));
    await expectRun("degraded", { reason: "blacklist-source-coverage-incomplete", reasons: ["blacklist-source-coverage-incomplete", "blacklist-snapshot-publication-failed", "blacklist-evm-amount-repair-failed", "blacklist-tron-amount-repair-failed"] }, { db: multiDb });

    mEvmLogs.mockRejectedValue(new TypeError("explorer down"));
    mAlchemyLogs.mockRejectedValue(new TypeError("rpc down"));
    mBackfill.mockRejectedValueOnce(new Error("repair boom"));
    installFetch(async () => new Response("down", { status: 500 }));
    const err = await settle(runSync());
    expect(err.result.status).toBe("error");
    expect(err.meta.reasons).toContain("blacklist-evm-amount-repair-failed");
    expect(err.meta.reasons?.[0]).toBe("blacklist-source-coverage-incomplete");
  });

  it("advances EVM sync state, withholds missing bootstrap floor, uses RPC/dRPC fallbacks, and orders backfill newest-first", async () => {
    const db1 = makeDb();
    vi.mocked(getEvmBlockNumber).mockResolvedValue(20000000);
    await syncBlacklist(buildTestOpts({ db: db1 }));
    expect(findStateFinalization(db1, BASE_KEY)?.binds[0]).toBeGreaterThan(19_950_000);
    expect(findStateFinalization(db1, ETH_KEY)?.binds[0]).toBeGreaterThan(0);
    expect(db1.getHistory().find((e) => e.sql.includes("FROM blacklist_events") && e.sql.includes("amount_status IN") && e.sql.includes("LIMIT ?"))?.sql).toContain("timestamp DESC");

    const c0 = CONTRACT_CONFIGS[0], prior = c0.startBlock;
    delete c0.startBlock;
    try {
      const db2 = makeDb();
      const r = await syncBlacklist(buildTestOpts({ db: db2 }));
      expect(findStateFinalization(db2, c0.configKey)?.binds[0]).toBe(0);
      expect(JSON.parse(String(r.metadata)).coverageFailureConfigs).toContainEqual(expect.objectContaining({ configKey: c0.configKey, samples: ["missing-bootstrap-block"] }));
    } finally { c0.startBlock = prior; }

    mAlchemyLogs.mockResolvedValueOnce(completeLogPage([makeAlchemyLog()], 20000000));
    mTimestamps.mockResolvedValueOnce(new Map([[20000000, 1718650752]]));
    const rpcRes = await runSync();
    expect([rpcRes.result.itemCount, rpcRes.meta.apiErrors, rpcRes.meta.rpcLogConfigs >= 1]).toEqual([1, 0, true]);

    mAlchemyLogs.mockResolvedValueOnce(completeLogPage([makeAlchemyLog()], 20000000));
    mTimestamps.mockResolvedValueOnce(new Map([[20000000, 1718650752]]));
    const fetchMock = installFetch(async ({ url: s }) => {
      if (s.includes("lb.drpc.org")) return jsonResp({ jsonrpc: "2.0", id: 1, result: "0x" });
      return s.includes("base-rpc.example") ? jsonResp({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) }) : emptyTronResponse();
    });
    expect((await runSync({ drpcApiKey: "drpc-key" })).result.itemCount).toBe(1);
    expect([called(fetchMock, "lb.drpc.org"), called(fetchMock, "base-rpc.example")]).toEqual([true, true]);
  });

  it.each([
    [null, 0, false, "degraded"], [60, 0, false, "ok"], [60, 1, false, "degraded"],
    [60, 0, true, "degraded"], [60, 0, "exhausted", "degraded"],
    [7 * 86400, 0, false, "degraded"], [-86400, 0, false, "degraded"],
  ] as const)("retains partial progress; success=%s failures=%s peerPartial=%s grades %s", async (success, failures, peerPartial, status) => {
    const base = CONTRACT_CONFIGS[1];
    const peer = { ...base, configKey: "base-peer" };
    const now = nowSec();
    CONTRACT_CONFIGS.push(peer);
    const db = makeDb(CONTRACT_CONFIGS.map((c) => ({
      config_key: c.configKey, last_block: c === base && success == null ? 0 : 19_950_000,
      last_succeeded_at: c === base && success == null ? null : now - (c === base ? success! : 60),
      consecutive_failures: c === base ? failures : 0,
      last_attempted_at: c.chain.chainId === "ethereum" ? 1 : 2,
    })));
    if (success == null) mAlchemyLogs.mockResolvedValueOnce(completeLogPage([], 20_000_000));
    mAlchemyLogs.mockResolvedValueOnce({
      logs: [], complete: false, scannedToBlock: 19_960_000, calls: 9, maxDepth: 3, failureReason: "provider-timeout",
    });
    if (peerPartial === true) mAlchemyLogs.mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 19_960_000, calls: 9, maxDepth: 3 });
    if (peerPartial === "exhausted") mAlchemyLogs.mockImplementationOnce(async (...args) => {
      if (args[5]) args[5].count = args[5].limit;
      return completeLogPage([], 20_000_000);
    });

    const result = await syncBlacklist(buildTestOpts({ db })).finally(() => CONTRACT_CONFIGS.pop());
    expect(result.status).toBe(status);
    expect(result.itemCount).toBe(0);
    const metadata = {
      ...JSON.parse(result.metadata),
      configLag: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [i, { cursorKind: "evm_block", frontier: 19_960_000, safeHead: 20_000_000, lag: 40_000 }])),
    };
    const pack = (data: Record<string, unknown>) => compactCronMetadataForPersistence(JSON.stringify(data), undefined, "sync-blacklist");
    const meta = JSON.parse(pack(metadata).metadata!);
    expect(meta.apiErrors).toBe(peerPartial === true ? 2 : 1);
    if (success && Math.abs(success) >= 86400) expect(meta.reason).toBe("blacklist-source-coverage-incomplete");
    if (peerPartial === "exhausted") expect(meta).toMatchObject({ reason: "blacklist-budget-exhausted", subrequestBudgetReached: true });
    expect(meta.apiErrorConfigs).toEqual([
      expect.objectContaining({
        configKey: base.configKey, stablecoin: "USDC", chainId: "base",
        reason: "partial-coverage", errorClass: "provider-timeout", failureSamples: ["provider-timeout"],
        frontier: 19_960_000, safeHead: 20_000_000, providerCalls: 9, maxSplitDepth: 3,
      }),
      ...(peerPartial === true ? [expect.objectContaining({ configKey: peer.configKey })] : []),
    ]);
    if (success == null) expect(JSON.parse(result.metadata).zeroCursorConfigs).toContain(base.configKey);
    if (status === "ok") {
      expect(meta.quality).toEqual({ reason: "blacklist-isolated-partial-coverage", configKey: base.configKey });
      for (const text of ["a", String.fromCharCode(0, 34, 92, 0x2603)]) {
        const sample = text.repeat(120).slice(0, 120);
        const entries = Array.from({ length: 10 }, (_, i) => ({
          ...meta.apiErrorConfigs[0], configKey: base.configKey + i, errorClass: i + sample, failureSamples: Array(4).fill(sample),
        }));
        const packed = pack({
          ...metadata, apiErrorConfigs: entries,
          apiErrorClasses: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i < 2 ? ["constructor", "__proto__"][i] : i + sample, 1])),
          schedulerAttemptKey: "attempt", resourcePressure: { outcome: "ok", pending: false },
        });
        const bounded = JSON.parse(packed.metadata!);
        expect.soft(packed.persistedBytes).toBeLessThanOrEqual(getCronMetadataBudgetBytes("sync-blacklist"));
        expect(bounded.apiErrorConfigs.map((e: { configKey: string }) => e.configKey)).toEqual(entries.map((e) => e.configKey));
        expect.soft(bounded.apiErrorDetailsOmitted).toBeGreaterThan(0);
        expect(Object.values<number>(bounded.apiErrorClasses).reduce((a, b) => a + b, 0)).toBe(20);
        expect.soft(Object.keys(bounded.apiErrorClasses).length).toBeLessThanOrEqual(10);
        expect.soft(Object.keys(bounded.apiErrorClasses).every((code) => /^[a-zA-Z0-9:._-]{1,64}$/.test(code))).toBe(true);
      }
    }
    const finalization = findStateFinalization(db, base.configKey);
    expect(finalization?.binds[0]).toBe(19_960_000);
    expect(finalization?.binds[2]).toBe(0);
    expect(finalization?.binds[11]).toBe("partial");
  });

  it("withholds shared Etherscan cursor on failed topic, advances multi-topic RPC OR-scan, and bounds zero-cursor startBlock", async () => {
    const eth = CONTRACT_CONFIGS.find((c) => c.chain.chainId === "ethereum")!, base = CONTRACT_CONFIGS.find((c) => c.chain.chainId === "base")!;
    const prevEth = eth.events, prevBase = base.events, prevStart = base.startBlock;
    const unbl = { signature: "UnBlacklisted(address)", topicHash: UNBLACKLISTED_TOPIC, eventType: "unblacklist" as const, hasAmount: false };
    try {
      eth.events = [...prevEth, unbl];
      mEvmLogs
        .mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog({ blockNumber: "0xc8", transactionHash: "0x" + "fa".repeat(32) })]))
        .mockResolvedValueOnce(failedEtherscanLogs()).mockResolvedValue(completeEtherscanLogs());
      const db1 = makeDb(), r1 = await runSync({ db: db1 });
      expect(r1.meta).toMatchObject({ apiErrors: 1, eventsFetched: 1 });
      expect([findStateFinalization(db1, ETH_KEY)?.binds[0], findStateFinalization(db1, ETH_KEY)?.binds[11]]).toEqual([0, "missing_topic"]);
      eth.events = prevEth;

      base.events = [...prevBase, unbl];
      mAlchemyLogs.mockClear();
      mRpcHead.mockResolvedValue(19_960_450);
      mAlchemyLogs.mockImplementationOnce(async (_r, _a, _t, _f, _to, b) => { b.count = b.limit; return completeLogPage([], 19_960_000); });
      const db2 = makeDb(), r2 = await runSync({ db: db2 });
      expect([r2.result.status, mAlchemyLogs.mock.calls.length, findStateFinalization(db2, BASE_KEY)?.binds[0], findStateFinalization(db2, BASE_KEY)?.binds[11]]).toEqual(["ok", 1, 19_960_000, "quiet"]);
      expect(r2.meta).toMatchObject({ scanSubrequestsUsed: 1_000, contractsSkipped: 0, runtimeBudgetReached: false, subrequestBudgetReached: false });
      expect(mAlchemyLogs.mock.calls[0]?.[2]).toEqual([{ index: 0, value: [BLACKLISTED_TOPIC, UNBLACKLISTED_TOPIC] }]);
      base.events = prevBase;

      mRpcHead.mockResolvedValue(20_000_450);
      base.startBlock = 1_000_000;
      // A planned reserve stop preserves the proven prefix.
      mAlchemyLogs.mockImplementationOnce(async (_r, _a, _t, _f, _to, b) => { b.count = b.limit - 2; return { ...completeLogPage([], 1_049_999), calls: 100 }; });
      const db3 = makeDb(), r3 = await runSync({ db: db3 });
      expect(r3.result.status).toBe("degraded");
      expect(r3.meta).toMatchObject({ producerSnapshotSkipped: false, producerSummarySnapshot: true, reason: "blacklist-source-coverage-incomplete", configLag: { [base.configKey]: { frontier: 1_049_999, safeHead: 20_000_000, lag: 18_950_001 } } });
      expect(r3.meta.coverageFailureConfigs).toContainEqual({ configKey: base.configKey, outcome: "incomplete", cursorKind: "evm_block", frontier: 1_049_999, safeHead: 20_000_000, lag: 18_950_001, samples: ["behind-safe-head"] });
      expect(r3.meta.coverageFailureConfigs.length).toBeLessThanOrEqual(6);
      const baseCall = mAlchemyLogs.mock.calls.filter((c) => c[1] === BASE_USDC).at(-1);
      expect([baseCall?.[3], baseCall?.[4], findStateFinalization(db3, BASE_KEY)?.binds[0]]).toEqual([1_000_000, 1_049_999, 1_049_999]);
    } finally { eth.events = prevEth; base.events = prevBase; base.startBlock = prevStart; }
  });

  it("accumulates 3-shard coverage across the full roster and resets on generation rotation", async () => {
    const peers = [2, 3].map((i) => ({ ...CONTRACT_CONFIGS[1], configKey: `base-s${i}`, contractAddress: `0x${String(i).repeat(40)}` }));
    CONTRACT_CONFIGS.push(...peers);
    const { sqlite, db } = sqliteFixtures.open();
    sqlite.function("unixepoch", nowSec);
    await useActualBatchExecute();
    serveRpc("base", "ethereum");
    const t0 = nowSec(), prior = t0 - 3600;
    const seed = sqlite.prepare("INSERT INTO blacklist_sync_state (config_key,last_block,cursor_value,cursor_kind,attempt_generation,last_attempted_at,last_succeeded_at) VALUES (?,?,?,?,1,?,?)");
    for (const c of CONTRACT_CONFIGS) {
      const cur = c.chain.type === "tron" ? (t0 - 1800) * 1000 : c.chain.chainId === "base" ? 19_950_000 : 100;
      seed.run(c.configKey, cur, cur, c.chain.type === "tron" ? "tron_timestamp_ms" : "evm_block", prior, prior);
    }
    mEvmLogs.mockImplementation(async (_c, _a, _t, _k, _f, to) => completeLogPage([], to));
    mAlchemyLogs.mockImplementation(async (_r, _a, _t, _f, to) => completeLogPage([], to));
    installFetch(async (req) => {
      if (req.url.includes("trongrid.io")) return emptyTronResponse();
      const b = await req.json() as { id: number; params?: unknown[] };
      const fin = b.params?.[0] === "finalized";
      return jsonResp({ jsonrpc: "2.0", id: b.id, result: { number: `0x${(fin ? 20_000_000 : Number(b.params?.[0])).toString(16)}`, hash: `0x${"11".repeat(32)}`, timestamp: `0x${(fin ? t0 - 100 : t0 - 1500).toString(16)}` } });
    });
    const val = (k: string) => sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(k)?.value as string | undefined;
    const spans = () => Object.keys(JSON.parse(val(BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY)!).spans).length;
    try {
      expect((await runSync({ db, shardCount: 3 })).meta).toMatchObject({ shardCount: 3, shardSelectedConfigs: 3, totalRosterConfigs: 5, oldestConfigSuccessAt: prior, outputPublishedAt: prior });
      expect([spans(), val(BLACKLIST_EVENT_COVERAGE_KEY)]).toEqual([3, undefined]);
      vi.setSystemTime((t0 + 60) * 1000);
      await runSync({ db, shardCount: 3 });
      expect([spans(), val(BLACKLIST_EVENT_COVERAGE_KEY)]).toEqual([4, undefined]);
      vi.setSystemTime((t0 + 120) * 1000);
      expect((await runSync({ db, shardCount: 3 })).meta).toMatchObject({ oldestConfigSuccessAt: t0, outputPublishedAt: t0 });
      expect(val(BLACKLIST_EVENT_COVERAGE_KEY)).toBeDefined();
      await invalidateBlacklistDerivedCaches(db);
      vi.setSystemTime((t0 + 180) * 1000);
      await runSync({ db, shardCount: 3 });
      expect([spans(), val(BLACKLIST_EVENT_COVERAGE_KEY)]).toEqual([1, undefined]);
    } finally { CONTRACT_CONFIGS.splice(-2, 2); }
  });
});
