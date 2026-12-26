import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { matchCacheLookup, createMockD1Preset } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import type * as AlchemyLogsModule from "../../lib/alchemy-logs";
import type * as AmountRecoveryModule from "../../lib/blacklist/amount-recovery";
import type * as TronAmountRecoveryModule from "../../lib/blacklist/tron-amount-recovery";
import type * as TronOrderRecoveryModule from "../../lib/blacklist/tron-order-recovery";

const sqliteFixtures = createLatestSchemaFixtureTracker();

function installFetch(implementation: (request: Request) => Response | Promise<Response>) {
  return mockFetch([{ match: () => true, respond: implementation }]);
}

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const emptyTronResponse = () => jsonResp({ success: true, data: [] });

vi.mock("../../lib/blacklist-contracts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/blacklist-contracts")>(),
  CONTRACT_CONFIGS: [
    {
      configKey: "ethereum-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      chain: { chainId: "ethereum", chainName: "Ethereum", evmChainId: 1, explorerUrl: "https://etherscan.io", type: "evm" },
      stablecoinId: "usdc-circle", stablecoin: "USDC",
      contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, startBlock: 1,
      events: [{ signature: "Blacklisted(address)", topicHash: "0xffa4e6181777692565cf28528fc88fd1516ea86b56da075235fa575af6a4b855", eventType: "blacklist", hasAmount: false }],
    },
    {
      configKey: "base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      chain: { chainId: "base", chainName: "Base", evmChainId: 8453, explorerUrl: "https://basescan.org", type: "evm" },
      stablecoinId: "usdc-circle", stablecoin: "USDC",
      contractAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, startBlock: 19950001,
      events: [{ signature: "Blacklisted(address)", topicHash: "0xffa4e6181777692565cf28528fc88fd1516ea86b56da075235fa575af6a4b855", eventType: "blacklist", hasAmount: false }],
    },
    {
      configKey: "tron-tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t",
      chain: { chainId: "tron", chainName: "Tron", evmChainId: null, explorerUrl: "https://tronscan.org", type: "tron" },
      stablecoinId: "usdt-tether", stablecoin: "USDT",
      contractAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", decimals: 6,
      events: [{ signature: "AddedBlackList(address)", topicHash: "0x42e160154868087d6bfdc0ca23d96a1c1cfa32f1b72ba9c306f83367e8cfd27b", eventType: "blacklist", hasAmount: false }],
    },
  ],
  getBlacklistConfigsForSymbolAndChain: () => [],
  getBlacklistConfigByContract: () => undefined,
}));

vi.mock("../../lib/blacklist/amount-recovery", async (importOriginal) => {
  const actual = await importOriginal<typeof AmountRecoveryModule>();
  return { ...actual, backfillAmounts: vi.fn(actual.backfillAmounts) };
});
vi.mock("../../lib/blacklist/tron-amount-recovery", async (importOriginal) => {
  const actual = await importOriginal<typeof TronAmountRecoveryModule>();
  return { ...actual, backfillTronBlacklistAmounts: vi.fn(actual.backfillTronBlacklistAmounts) };
});
vi.mock("../../lib/blacklist/tron-order-recovery", async (importOriginal) => {
  const actual = await importOriginal<typeof TronOrderRecoveryModule>();
  return { ...actual, resolveTronBlacklistOrder: vi.fn(actual.resolveTronBlacklistOrder) };
});
vi.mock("../../lib/blacklist-gaps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/blacklist-gaps")>();
  return { ...actual, materializeBlacklistGapMetrics: vi.fn(actual.materializeBlacklistGapMetrics) };
});
vi.mock("../../lib/alchemy-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof AlchemyLogsModule>()),
  fetchAlchemyLogs: vi.fn(async () => (completeLogPage([], 20000000))),
  getAlchemyBlockNumber: vi.fn(async () => 20000450),
  resolveBlockTimestamps: vi.fn(async () => new Map()),
}));

vi.mock("../../lib/evm-logs", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/evm-logs")>(),
  createBudget: vi.fn((limit = 900) => ({ count: 0, limit })),
  budgetExhausted: vi.fn((b: { count: number; limit: number }) => b.count >= b.limit),
  createRateLimiter: vi.fn((requestsPerSecond: number) =>
    Object.assign(async <T>(fn: () => Promise<T>) => fn(), { requestsPerSecond }),
  ),
  decodeAddress: vi.fn((hex: string) => "0x" + hex.slice(-40)),
  decodeUint256Word: vi.fn((hex: string | null | undefined) =>
    typeof hex === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(hex) ? 1000000 : null,
  ),
  decodeUint256AtSlotOrNull: vi.fn(() => 1000000),
  getEvmBlockNumber: vi.fn(async () => 20010000),
  fetchEvmLogsForTopic: vi.fn(async () => []),
  fetchEvmLogsForTopicWithCompleteness: vi.fn(async () => (completeLogPage([], 99999999))),
  readDataWord: vi.fn((hex: string, slotIndex: number) => {
    const cleaned = hex.startsWith("0x") ? hex.slice(2) : hex;
    const start = slotIndex * 64;
    return cleaned.length >= start + 64 ? "0x" + cleaned.slice(start, start + 64) : null;
  }),
}));

vi.mock("../../lib/chain-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/chain-registry")>()),
  getChainRpc: vi.fn((_chainRpcs: Map<string, unknown>, chainId: string) =>
    chainId === "base" ? baseChainRpcConfig() : undefined,
  ),
}));

function baseChainRpcConfig(): ChainRpcConfig {
  return {
    chainId: "base", chainName: "Base", type: "evm", explorerUrl: "https://basescan.org",
    endpoints: [{ url: "https://base-rpc.example", operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full" }],
  };
}

vi.mock("../../lib/bigint", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/bigint")>(),
  decimalNumberFromBigInt: vi.fn((value: bigint, decimals: number) => Number(value) / Math.pow(10, decimals)),
}));
vi.mock("../../lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/db")>()),
  batchExecute: vi.fn(async (_db, stmts: D1PreparedStatement[]) => stmts.length),
}));
vi.mock("@shared/types/chain-identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/types/chain-identity")>();
  return {
    ...actual,
    resolveChainId: (chain: string | number) =>
      typeof chain === "number" ? actual.resolveChainId(chain) : chain.trim().toLowerCase(),
    normalizeChainId: (chain: string) => chain.trim().toLowerCase(),
  };
});

import { compactCronMetadataForPersistence, getCronMetadataBudgetBytes } from "../../lib/cron-metadata-persistence";
import { syncBlacklist, type SyncBlacklistOptions } from "../sync-blacklist";
import { fetchEvmLogsForTopicWithCompleteness, getEvmBlockNumber } from "../../lib/evm-logs";
import type { EtherscanLogEntry, EvmLogFetchResult } from "../../lib/evm-logs";
import { batchExecute } from "../../lib/db";
import { fetchAlchemyLogs, getAlchemyBlockNumber, resolveBlockTimestamps } from "../../lib/alchemy-logs";
import { getChainRpc, type ChainRpcConfig } from "../../lib/chain-registry";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS } from "../blacklist/config-scan";
import { backfillAmounts } from "../../lib/blacklist/amount-recovery";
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

function completeLogPage<T>(logs: T[], scannedToBlock: number) {
  return { logs, complete: true, scannedToBlock, calls: 1, maxDepth: 0 };
}

const BLACKLISTED_TOPIC = "0xffa4e6181777692565cf28528fc88fd1516ea86b56da075235fa575af6a4b855";
const UNBLACKLISTED_TOPIC = "0x117e3210bb9aa7d9baff172026820255c6f6c30ba8999d1c2fd88e2848137c4e";
const TOPIC_USER = "0x000000000000000000000000abcdef1234567890abcdef1234567890abcdef12";
const ETH_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const mockD1 = createMockD1Preset([
  { match: "blacklist-summary-fence-capture", rows: [], first: { generation: null, summaryValue: null, rollbackValue: null, rollbackUpdatedAt: null } },
  { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null },
  { match: "SELECT value FROM cache WHERE key = ?", rows: [], first: null },
  { match: "blacklist:decode-retry:", rows: [] },
  { match: "INSERT INTO cache", rows: [] },
  { match: "DELETE FROM cache WHERE key = ?", rows: [] },
  { match: "FROM blacklist_current_balances", rows: [] },
  { match: "INSERT INTO blacklist_current_balances", rows: [] },
  { match: "UPDATE blacklist_current_balances", rows: [] },
  { match: "DELETE FROM blacklist_current_balances", rows: [] },
  { match: "FROM blacklist_amount_repair_queue", rows: [] },
  { match: "FROM blacklist_reconciliation_runs", rows: [], first: null },
  { match: "blacklist-amount-repair-queue-", rows: [] },
  { match: "blacklist-amount-recovery-evm-candidates", rows: [] },
  { match: "blacklist-tron-replay-candidates", rows: [] },
  { match: "UPDATE blacklist_events", rows: [] },
  { match: "INSERT OR IGNORE INTO blacklist_events", rows: [] },
  { match: "blacklist-summary-snapshot-write", rows: [] },
  { match: "blacklist-gap-metrics-cache-write", rows: [] },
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
    vi.setSystemTime(new Date("2025-06-15T12:00:00Z"));
    vi.clearAllMocks();
    vi.mocked(batchExecute).mockImplementation(async (_db, stmts) => stmts.length);
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValue(completeEtherscanLogs());
    vi.mocked(getEvmBlockNumber).mockResolvedValue(20010000);
    vi.mocked(fetchAlchemyLogs).mockResolvedValue(completeLogPage([], 20000000));
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(20000450);
    vi.mocked(resolveBlockTimestamps).mockResolvedValue(new Map());
    vi.mocked(getChainRpc).mockImplementation((_chainRpcs: Map<string, unknown>, chainId: string) =>
      chainId === "base" ? baseChainRpcConfig() : undefined,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    sqliteFixtures.closeAll();
  });

  it.each(["scan", "gaps", "own", "foreign-before", "foreign-after", "crash"])(
    "fences producer publication across %s interleaving in SQLite", async (phase) => {
      const { sqlite, db } = sqliteFixtures.open();
      sqlite.function("unixepoch", () => Math.floor(Date.now() / 1000));
      const now = Math.floor(Date.now() / 1000);
      const actualDb = await vi.importActual<typeof import("../../lib/db")>("../../lib/db");
      const actualGaps = await vi.importActual<typeof import("../../lib/blacklist-gaps")>("../../lib/blacklist-gaps");
      const actualOrder = await vi.importActual<typeof TronOrderRecoveryModule>("../../lib/blacklist/tron-order-recovery");
      vi.mocked(batchExecute).mockImplementation(actualDb.batchExecute);
      installFetch(async () => new Response(JSON.stringify({ success: true, data: [] })));
      await materializeBlacklistSummarySnapshot(db, now, now);
      const invalidate = vi.fn(() => invalidateBlacklistDerivedCaches(db));
      const stored = () => sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY);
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
        vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementationOnce(async () => {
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
      vi.mocked(resolveTronBlacklistOrder).mockImplementationOnce(async (...args) => {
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
          expect(stored()).toBeUndefined();
          expect((await handleBlacklistSummary(db)).status).toBe(200);
          expect(stored()).toBeDefined();
        }
      } else {
        expect(meta).toMatchObject({ producerSummarySnapshot: false, producerSnapshotReason: "superseded", reason: "superseded" });
        expect(result.status).toBe("degraded");
        expect(stored()).toBeUndefined();
      }
    },
  );

  it("handles normal writes, duplicate skips, scan exceptions, chain error isolation, and open circuits", async () => {
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog()]));
    installFetch(emptyTronResponse);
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
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog({ transactionHash: "0x" + "de".repeat(32) })]));
    installFetch(emptyTronResponse);
    const dup = await runSync({ db: dupDb });
    expect([dup.result.itemCount, dup.meta.rowsWritten, dup.meta.eventsFetched, dup.meta.enrichAttempted, dup.meta.currentBalanceCacheUpdated]).toEqual([0, 0, 1, 0, 0]);

    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockRejectedValueOnce(new TypeError("explorer down"));
    installFetch(emptyTronResponse);
    expect((await runSync()).meta).toMatchObject({ apiErrors: 1, apiErrorClasses: { TypeError: 1 } });

    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValueOnce(failedEtherscanLogs());
    const isoFetch = installFetch(async (u: string | Request) => {
      const s = typeof u === "string" ? u : u.url;
      if (s.includes("trongrid.io/v1/contracts") && s.includes("event_name=AddedBlackList")) return makeTronEventResponse("ab", "0x" + "de".repeat(20));
      if (s.includes("trongrid.io/v1/contracts")) return emptyTronResponse();
      return s.includes("etherscan.io") ? jsonResp({ result: "0x1312d00" }) : jsonResp({ success: true, data: [{ trc20: [] }] });
    });
    const iso = await runSync();
    expect([iso.result.itemCount, iso.meta.apiErrors, isoFetch.mock.calls.some(([u]) => String(u).includes("trongrid.io"))]).toEqual([1, 1, true]);

    vi.clearAllMocks();
    vi.mocked(fetchAlchemyLogs).mockResolvedValue(completeLogPage([], 20000000));
    vi.mocked(getAlchemyBlockNumber).mockResolvedValue(20000450);
    const ethOpen = openCircuitDb("circuit:etherscan", Math.floor(Date.now() / 1000));
    const ethFetch = installFetch(async (u: string | Request) => {
      const s = typeof u === "string" ? u : u.url;
      return s.includes("trongrid.io/v1/contracts") && s.includes("event_name=AddedBlackList")
        ? makeTronEventResponse("cd", "0x00000000000000000000000000000000000000cd") : emptyTronResponse();
    });
    const ethRes = await runSync({ db: ethOpen });
    expect([ethRes.result.status, ethRes.result.itemCount, ethRes.meta.etherscanCircuitSkips > 0, ethFetch.mock.calls.some(([u]) => String(u).includes("trongrid.io"))]).toEqual(["degraded", 1, true, true]);
    expect(fetchEvmLogsForTopicWithCompleteness).not.toHaveBeenCalled();
    expect(fetchAlchemyLogs).toHaveBeenCalled();

    const tronOpen = openCircuitDb("circuit:trongrid", Math.floor(Date.now() / 1000));
    const tronFetch = installFetch(emptyTronResponse);
    const tronRes = await runSync({ db: tronOpen });
    expect(tronRes.result.status).toBe("degraded");
    expect(tronRes.meta.tronGridCircuitSkips).toBeGreaterThan(0);
    expect(tronRes.meta).toMatchObject({ tronAmountRepairOutcome: "skipped", tronAmountRepairReason: "provider-circuit-open", tronOrderOutcome: "skipped", tronAmountRepairAttempted: null, tronAmountRepairLimit: null, tronOrderBlocksAttempted: null });
    expect(tronOpen.getHistory().some((e) => e.sql.includes("blacklist-tron-replay-candidates"))).toBe(false);
    expect(tronFetch.mock.calls.some(([u]) => String(u).includes("trongrid.io/v1/contracts"))).toBe(false);
  });

  it("keeps a historical Tron event unresolved after refreshing its current balance", async () => {
    const { sqlite } = sqliteFixtures.open();
    const history: string[] = [];
    const db = createSqliteD1(sqlite, { onRun: (sql) => history.push(sql), onAll: (sql) => history.push(sql) });
    const actualDb = await vi.importActual<typeof import("../../lib/db")>("../../lib/db");
    vi.mocked(batchExecute).mockImplementation(actualDb.batchExecute);

    installFetch(async (url: string | Request) => {
      const urlStr = typeof url === "string" ? url : url.url;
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
      rows: [{ configKey: CONTRACT_CONFIGS[0].configKey, count: 2 }],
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
    installFetch(emptyTronResponse);

    const outcomePromise = syncBlacklist(buildTestOpts({ db })).then(
      (result) => ({ result, error: null }),
      (caught: unknown) => ({ result: null, error: caught }),
    );
    await vi.runAllTimersAsync();
    const outcome = await outcomePromise;
    if (recovers) {
      expect(outcome.error).toBeNull();
      expect(outcome.result?.status).toBe("ok");
      expect(JSON.parse(outcome.result!.metadata)).toMatchObject({
        configsSucceeded: CONTRACT_CONFIGS.length, decodeRetryCounts: { [CONTRACT_CONFIGS[0].configKey]: 2 },
      });
    } else {
      expect(outcome.result).toBeNull();
      expect(outcome.error).toEqual(new Error(error));
    }
    expect(diagnosticAttempts).toBe(attempts);
  });

  it("returns zero events when all APIs return empty", async () => {
    const db = makeDb(CONTRACT_CONFIGS.map((c) => ({
      config_key: c.configKey, last_block: 0, cursor_value: 0,
      attempt_generation: 1, last_succeeded_at: Math.floor(Date.now() / 1000) - 60,
    })));
    installFetch(emptyTronResponse);
    const { result, meta } = await runSync({ db });

    expect(result.itemCount).toBe(0);
    expect(meta).toMatchObject({
      apiErrors: 0, rowsWritten: 0, eventsFetched: 0, producerGapMetricSnapshots: 2, producerSummarySnapshot: true,
    });
    expect(db.getHistory().some((e) => e.sql.includes("blacklist-summary-snapshot-write"))).toBe(true);
  });

  it.each([
    { lag: 52, expectedStatus: "ok" },
    { lag: BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS, expectedStatus: "ok" },
    { lag: BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS + 1, expectedStatus: "degraded" },
  ])("uses the measured lag tolerance for run status ($lag blocks)", async ({ lag, expectedStatus }) => {
    const priorSuccess = Math.floor(Date.now() / 1000) - 3600;
    const db = makeDb(CONTRACT_CONFIGS.map((c) => ({
      config_key: c.configKey,
      last_block: c.chain.chainId === "base" ? 19_950_000 - lag : 0,
      cursor_value: c.chain.chainId === "base" ? 19_950_000 - lag : 0,
      attempt_generation: 1, last_succeeded_at: priorSuccess,
    })));
    vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce(completeLogPage([], 20_000_000 - lag));
    installFetch(emptyTronResponse);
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
    const now = Math.floor(Date.now() / 1000);
    const priorSuccess = previouslySucceeded ? now - 2 * 86400 : null;
    const db = makeDb(CONTRACT_CONFIGS.map((c) => ({
      config_key: c.configKey, last_block: 0, cursor_value: 0, attempt_generation: 1, last_succeeded_at: priorSuccess,
    })));
    vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce({ logs: [], complete, scannedToBlock: 19_960_000, calls: 9, maxDepth: 3 });
    installFetch(emptyTronResponse);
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
    const write = db.getHistory().find((e) => e.sql.includes("blacklist-summary-snapshot-write"));
    expect(write).toBeDefined();
    expect(JSON.parse(String(write!.binds[1]))).toMatchObject({
      materializedAt: now, freshnessTs: expectedClock, freshnessStatus: "ok",
      payload: { refresh: { observedAt: now, onboardingConfigCount: expectedOnboarding, behindConfigs: [expect.objectContaining({ lastSucceededAt: priorSuccess })] } },
    });
    expect(write!.binds[2]).toBe(now);
  });

  it("handles runtime tail budgets, EVM repair tail caps, and one-contract budget exhaustion", async () => {
    installFetch(async () => { vi.setSystemTime(new Date("2025-06-15T12:09:30Z")); return emptyTronResponse(); });
    const stopDb = makeDb(), stop = await runSync({ db: stopDb });
    expect([stop.result.status, stop.meta.contractsSkipped > 0, stopDb.getHistory().some((e) => e.sql.includes("blacklist-summary-snapshot-write"))]).toEqual(["degraded", true, false]);
    expect(stop.meta).toMatchObject({ runtimeBudgetReached: true, producerSnapshotSkipped: true, producerSnapshotAttempts: 0 });

    vi.setSystemTime(new Date("2025-06-15T12:00:00Z"));
    vi.mocked(resolveTronBlacklistOrder).mockClear(); vi.mocked(backfillTronBlacklistAmounts).mockClear();
    const startedAt = Date.now(), longDb = makeDb();
    vi.mocked(backfillAmounts).mockImplementationOnce(async (_db, _key, _limiter, budget, _signal, options) => {
      expect([options?.attemptDeadlineMs, options?.attemptDeadlineMs]).toEqual([budget.deadlineMs - 55_000, startedAt + 590_000]);
      vi.setSystemTime(options!.attemptDeadlineMs!);
      return { runtimeBudgetReached: false, repairWindowExhausted: true, attempted: 400, resolved: 400, retried: 0, unrecoverable: 0 };
    });
    vi.mocked(resolveTronBlacklistOrder).mockImplementationOnce(async () => { vi.setSystemTime(Date.now() + 10_000); return { blocksAttempted: 1, positionsResolved: 2, blocksDeferred: 0 }; });
    vi.mocked(backfillTronBlacklistAmounts).mockImplementationOnce(async () => { vi.setSystemTime(Date.now() + 10_000); return { runtimeBudgetReached: false, attempted: 0, resolved: 0, retried: 0, parked: 0, unrecoverable: 0, limit: 24 }; });
    installFetch(emptyTronResponse);
    const longRes = await runSync({ db: longDb });
    expect(longRes.result.status).toBe("ok");
    expect(longRes.meta).toMatchObject({ runtimeBudgetReached: false, amountRepairOutcome: "partial", amountRepairReason: "maintenance-tail-reserved", amountRepairAttempted: 400, tronOrderOutcome: "ok", tronAmountRepairOutcome: "ok", producerSnapshotSkipped: false, producerSnapshotWindowUnavailable: false, producerSummarySnapshot: true, producerGapMetricSnapshots: 2 });
    expect([vi.mocked(resolveTronBlacklistOrder).mock.calls.length, vi.mocked(backfillTronBlacklistAmounts).mock.calls.length, longDb.getHistory().some((e) => e.sql.includes("FROM cache AS debt"))]).toEqual([1, 1, true]);

    vi.setSystemTime(new Date("2025-06-15T12:00:00Z"));
    vi.mocked(backfillAmounts).mockClear();
    const tailDb = mockD1([
      { match: "blacklist_sync_state", rows: [] },
      { match: "blacklist-amount-recovery-evm-candidates", rows: [{ id: "repair-row-1", chain_id: "ethereum", event_type: "blacklist", address: "0x1111111111111111111111111111111111111111", block_number: 100, stablecoin: "USDC", tx_hash: "0xrepair", config_key: null, contract_address: null, amount_attempt_count: 0, amount_last_attempted_at: null, amount_last_error_class: null, amount_last_provider: null, amount_source: "unavailable", queue_attempt_count: 0 }] },
      { match: "blacklist_events", rows: [] },
    ]);
    vi.mocked(fetchAlchemyLogs).mockImplementationOnce(async () => { vi.setSystemTime(new Date("2025-06-15T12:10:05Z")); return completeLogPage([], 20000000); });
    installFetch(async () => jsonResp({ result: "0x0000000000000000000000000000000000000000000000000000000000989680" }));
    const tailRes = await runSync({ db: tailDb });
    expect([tailRes.result.status, tailDb.getHistory().find((e) => e.sql.includes("blacklist-amount-recovery-evm-candidates")), vi.mocked(backfillAmounts).mock.calls[0][5]?.maxRows]).toEqual(["degraded", undefined, 10]);
    expect(tailRes.meta).toMatchObject({ runtimeBudgetReached: true, amountRepairTailWindowUsed: true, amountRepairTailLimit: 10, amountRepairAttempted: 0, amountRepairResolved: 0, amountRepairRetried: 0, amountRepairOutcome: "partial", amountRepairReason: "maintenance-tail-reserved", maintenanceRuntimeBudgetMs: 645_000 });

    vi.setSystemTime(new Date("2025-06-15T12:00:00Z"));
    const oneDb = makeDb();
    vi.mocked(fetchAlchemyLogs).mockImplementationOnce(async () => { vi.setSystemTime(new Date("2025-06-15T12:09:30Z")); return completeLogPage([], 20000000); });
    installFetch(emptyTronResponse);
    const oneRes = await runSync({ db: oneDb });
    expect([oneRes.result.status, oneDb.getHistory().some((e) => e.sql.includes("blacklist-summary-snapshot-write"))]).toEqual(["degraded", false]);
    expect(oneRes.meta).toMatchObject({ runtimeBudgetReached: true, contractsSkipped: 1, incompleteRuntimeConfigs: 0, subrequestBudgetReached: false, producerSnapshotWindowUnavailable: false, producerSnapshotSkipped: true });
  });

  it.each([
    ["blacklist-gap-metrics-cache-write", "materializeBlacklistGapMetrics", 0, undefined],
    ["blacklist-summary-snapshot-write", "materializeBlacklistSummarySnapshot", 2, undefined],
    ...["once", "twice", "late"].map((mode) => ["blacklist-summary-per-coin-event-counts", "materializeBlacklistSummarySnapshot", 2, mode] as const),
  ] as const)("retains bounded publication diagnostics for %s %s %s %s", async (match, operation, gaps, mode) => {
    const startedAt = Date.now();
    const retried = mode === "once" || mode === "twice";
    const error = mode ? "D1 DB is overloaded: consumed within a 10 second window" : "snapshot write failed".repeat(40);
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
    installFetch(emptyTronResponse);
    const pending = runSync({ db, onProgress });
    await vi.runAllTimersAsync();
    const { result, meta } = await pending;
    if (mode === "late") expect(Date.now() - startedAt).toBeLessThan(635_000);
    if (mode === "once") {
      expect(result.status).toBe("ok");
      expect(meta.producerSummarySnapshot).toBe(true);
      expect(materializeBlacklistGapMetrics).toHaveBeenCalledTimes(2);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(10_000);
      expect(db.getHistory().find((r) => r.sql.includes("blacklist-summary-snapshot-write"))?.binds[2]).toBe(startedAt / 1000);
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

  describe("outcome truth", () => {
    const emptyOk = () => installFetch(emptyTronResponse);

    it("reports empty repair ok, repair/order/replay throw attribution, circuit/budget/tail skips, and status priority", async () => {
      emptyOk();
      const ok = await runSync();
      expect([ok.result.status, ok.meta.reasons]).toEqual(["ok", undefined]);
      for (const p of ["amountRepair", "tronOrder", "tronAmountRepair"]) expect([ok.meta[`${p}Outcome`], ok.meta[`${p}Reason`]]).toEqual(["ok", null]);
      expect(ok.meta).toMatchObject({ amountRepairAttempted: 0, tronAmountRepairAttempted: 0, tronOrderBlocksAttempted: 0 });

      vi.mocked(backfillAmounts).mockRejectedValueOnce(new Error("repair boom"));
      expect((await runSync())).toMatchObject({ result: { status: "degraded" }, meta: { reason: "blacklist-evm-amount-repair-failed", reasons: ["blacklist-evm-amount-repair-failed"], amountRepairOutcome: "failed", amountRepairAttempted: null, amountRepairResolved: null, tronAmountRepairOutcome: "ok" } });

      vi.mocked(resolveTronBlacklistOrder).mockRejectedValueOnce(new Error("order boom"));
      vi.mocked(backfillTronBlacklistAmounts).mockClear();
      expect((await runSync())).toMatchObject({ result: { status: "degraded" }, meta: { reasons: ["blacklist-tron-order-repair-failed"], tronOrderOutcome: "failed", tronOrderBlocksAttempted: null, tronAmountRepairOutcome: "skipped", tronAmountRepairReason: "tron-order-repair-failed", tronAmountRepairAttempted: null } });
      expect(backfillTronBlacklistAmounts).not.toHaveBeenCalled();

      vi.mocked(backfillTronBlacklistAmounts).mockRejectedValueOnce(new Error("replay boom"));
      expect((await runSync())).toMatchObject({ result: { status: "degraded" }, meta: { reasons: ["blacklist-tron-amount-repair-failed"], tronOrderOutcome: "ok", tronOrderBlocksAttempted: 0, tronAmountRepairOutcome: "failed", tronAmountRepairLimit: null } });

      for (const pageCapReached of [false, true]) {
        vi.mocked(backfillTronBlacklistAmounts).mockResolvedValueOnce({ runtimeBudgetReached: !pageCapReached, pageCapReached, attempted: 2, resolved: 1, retried: 1, parked: 0, unrecoverable: 0, limit: 24 });
        const { result, meta } = await runSync();
        expect(result.status).toBe(pageCapReached ? "ok" : "degraded");
        expect(meta).toMatchObject({ tronAmountRepairOutcome: "partial", tronAmountRepairReason: pageCapReached ? "blacklist-tron-amount-repair-page-cap" : "blacklist-budget-exhausted", tronAmountRepairAttempted: 2, tronAmountRepairLimit: 24, producerSnapshotSkipped: false, producerSummarySnapshot: true });
        expect(meta.quality?.reason).toBe(pageCapReached ? meta.tronAmountRepairReason : undefined);
      }

      vi.mocked(backfillAmounts).mockClear();
      expect((await runSync({ db: openCircuitDb("circuit:etherscan", Math.floor(Date.now() / 1000)) })).meta)
        .toMatchObject({ amountRepairOutcome: "skipped", amountRepairReason: "provider-circuit-open", amountRepairAttempted: null });
      expect(backfillAmounts).not.toHaveBeenCalled();

      const mockRepair = (n: number, expectCount?: number) => vi.mocked(backfillAmounts).mockImplementationOnce(async (_d, _k, _l, b) => {
        if (expectCount != null) expect([b.subrequestBudget.count, b.subrequestBudget.limit]).toEqual([expectCount, 750]);
        b.subrequestBudget.count += n;
        return { runtimeBudgetReached: false, attempted: n, resolved: n, retried: 0, unrecoverable: 0 };
      });
      vi.mocked(fetchAlchemyLogs).mockImplementationOnce(async (_r, _a, _t, _f, to, b) => { b.count = b.limit; return completeLogPage([], to); });
      mockRepair(25, 600);
      expect(await runSync()).toMatchObject({ result: { status: "degraded" }, meta: { reason: "blacklist-budget-exhausted", contractsSkipped: 1, scanSubrequestBudgetLimit: 600, maintenanceSubrequestReserve: 300, scanSubrequestBudgetReached: true, subrequestBudgetReached: true, budgetUsed: 625, budgetLimit: 900, amountRepairOutcome: "ok", amountRepairAttempted: 25, tronAmountRepairOutcome: "ok" } });

      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementationOnce(async (_i, _c, _t, _k, _f, to, _d, _l, b) => { b.count = 500; return completeLogPage([], to); });
      mockRepair(150);
      expect(await runSync()).toMatchObject({ result: { status: "ok" }, meta: { scanSubrequestBudgetReached: false, subrequestBudgetReached: false, budgetUsed: 650, budgetLimit: 900, amountRepairOutcome: "ok", producerSummarySnapshot: true } });

      // Coverage publication spending the 900th subrequest (899 -> 900) preserves pre-publication admission and reports final exhaustion.
      const covNow = Math.floor(Date.now() / 1000), covPrior = covNow - 3600;
      const covDb = makeDb(CONTRACT_CONFIGS.map((c) => {
        const cur = c.chain.type === "tron" ? (covNow - 1800) * 1000 : c.chain.chainId === "base" ? 19_950_000 : 100;
        return { config_key: c.configKey, last_block: cur, cursor_value: cur, cursor_kind: c.chain.type === "tron" ? "tron_timestamp_ms" : "evm_block", attempt_generation: 1, last_attempted_at: covPrior, last_succeeded_at: covPrior };
      }));
      vi.mocked(getChainRpc).mockImplementation((_r, id) => id === "base" || id === "ethereum" ? { ...baseChainRpcConfig(), chainId: id } : undefined);
      vi.mocked(resolveTronBlacklistOrder).mockImplementationOnce(async (_d, ctx) => {
        ctx.budget.count = 899;
        return { blocksAttempted: 0, positionsResolved: 0, blocksDeferred: 0 };
      });
      installFetch(async (req) => {
        if (req.url.includes("trongrid.io")) return emptyTronResponse();
        const body = await req.json() as { id: number };
        return jsonResp({ jsonrpc: "2.0", id: body.id, result: { number: "0x1312d00", hash: `0x${"11".repeat(32)}`, timestamp: `0x${(covNow - 100).toString(16)}` } });
      });
      try {
        expect(await runSync({ db: covDb })).toMatchObject({ result: { status: "ok" }, meta: { scanSubrequestBudgetReached: false, subrequestBudgetReached: true, budgetUsed: 900, budgetLimit: 900, producerSnapshotSkipped: false, producerSummarySnapshot: true } });
      } finally {
        vi.mocked(getChainRpc).mockImplementation((_r, id) => id === "base" ? baseChainRpcConfig() : undefined);
        installFetch(emptyTronResponse);
      }

      vi.mocked(backfillAmounts).mockClear();
      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementationOnce(async (_i, _c, _t, _k, _f, to, _d, _l, b) => { b.count = 900; return completeLogPage([], to); });
      expect((await runSync()).meta).toMatchObject({ scanSubrequestBudgetReached: true, subrequestBudgetReached: true, tronAmountRepairOutcome: "skipped", tronAmountRepairReason: "subrequest-budget-exhausted", amountRepairOutcome: "skipped", amountRepairReason: "subrequest-budget-exhausted", amountRepairAttempted: null });
      expect(backfillAmounts).not.toHaveBeenCalled();

      const startedAt = Date.now();
      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementationOnce(async () => { vi.setSystemTime(startedAt + 650_000); return completeEtherscanLogs(); });
      const tailDb = makeDb();
      expect((await runSync({ db: tailDb })).meta).toMatchObject({ amountRepairOutcome: "skipped", amountRepairReason: "maintenance-budget-exhausted", amountRepairAttempted: null });
      expect(backfillAmounts).not.toHaveBeenCalled();
      expect(tailDb.getHistory().some((e) => e.sql.includes("blacklist-amount-repair-queue-enqueue"))).toBe(true);

      vi.setSystemTime(new Date("2025-06-15T12:00:00Z"));
      const debtDb = makeDb([], [{ match: "FROM cache AS debt", rows: [], throwError: new Error("D1_ERROR: internal error; reference = overloaded") }]);
      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog()]));
      const nowSec = Math.floor(Date.now() / 1000);
      const debtPending = runSync({ db: debtDb });
      await vi.runAllTimersAsync();
      const debt = await debtPending;
      expect([debt.result.status, debt.result.itemCount]).toEqual(["degraded", 1]);
      expect(debt.meta.reasons).toContain("blacklist-current-balance-debt-repair-failed");
      expect(debt.meta).toMatchObject({ reason: "blacklist-current-balance-debt-repair-failed", currentBalanceDebtOutcome: "failed", currentBalanceDebtReason: "repair-threw", configsAttempted: CONTRACT_CONFIGS.length, configsSucceeded: CONTRACT_CONFIGS.length, rowsWritten: 1, outputPublishedAt: nowSec });

      const multiDb = makeDb([], [{ match: "blacklist-summary-snapshot-write", rows: [], throwError: new Error("snapshot write failed") }]);
      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockRejectedValueOnce(new TypeError("explorer down"));
      vi.mocked(backfillAmounts).mockRejectedValueOnce(new Error("repair boom"));
      vi.mocked(backfillTronBlacklistAmounts).mockRejectedValueOnce(new Error("replay boom"));
      expect(await runSync({ db: multiDb })).toMatchObject({ result: { status: "degraded" }, meta: { reason: "blacklist-source-coverage-incomplete", reasons: ["blacklist-source-coverage-incomplete", "blacklist-snapshot-publication-failed", "blacklist-evm-amount-repair-failed", "blacklist-tron-amount-repair-failed"] } });

      vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockRejectedValue(new TypeError("explorer down"));
      vi.mocked(fetchAlchemyLogs).mockRejectedValue(new TypeError("rpc down"));
      vi.mocked(backfillAmounts).mockRejectedValueOnce(new Error("repair boom"));
      installFetch(async () => new Response("down", { status: 500 }));
      const errPending = runSync();
      await vi.runAllTimersAsync();
      const err = await errPending;
      expect(err.result.status).toBe("error");
      expect(err.meta.reasons).toContain("blacklist-evm-amount-repair-failed");
      expect(err.meta.reasons?.[0]).toBe("blacklist-source-coverage-incomplete");
    });
  });

  it("advances EVM sync state, withholds missing bootstrap floor, uses RPC/dRPC fallbacks, and orders backfill newest-first", async () => {
    const db1 = makeDb();
    vi.mocked(getEvmBlockNumber).mockResolvedValue(20000000);
    installFetch(emptyTronResponse);
    await syncBlacklist(buildTestOpts({ db: db1 }));
    expect(findStateFinalization(db1, `base-${BASE_USDC}`)?.binds[0]).toBeGreaterThan(19_950_000);
    expect(findStateFinalization(db1, `ethereum-${ETH_USDC}`)?.binds[0]).toBeGreaterThan(0);
    expect(db1.getHistory().find((e) => e.sql.includes("FROM blacklist_events") && e.sql.includes("amount_status IN") && e.sql.includes("LIMIT ?"))?.sql).toContain("timestamp DESC");

    const c0 = CONTRACT_CONFIGS[0], prior = c0.startBlock;
    delete c0.startBlock;
    try {
      const db2 = makeDb();
      const r = await syncBlacklist(buildTestOpts({ db: db2 }));
      expect(findStateFinalization(db2, c0.configKey)?.binds[0]).toBe(0);
      expect(JSON.parse(String(r.metadata)).coverageFailureConfigs).toContainEqual(expect.objectContaining({ configKey: c0.configKey, samples: ["missing-bootstrap-block"] }));
    } finally { c0.startBlock = prior; }

    vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce(completeLogPage([makeAlchemyLog()], 20000000));
    vi.mocked(resolveBlockTimestamps).mockResolvedValueOnce(new Map([[20000000, 1718650752]]));
    const rpcRes = await runSync();
    expect([rpcRes.result.itemCount, rpcRes.meta.apiErrors, rpcRes.meta.rpcLogConfigs >= 1]).toEqual([1, 0, true]);

    vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce(completeLogPage([makeAlchemyLog()], 20000000));
    vi.mocked(resolveBlockTimestamps).mockResolvedValueOnce(new Map([[20000000, 1718650752]]));
    const fetchMock = installFetch(async (u: string | Request) => {
      const s = typeof u === "string" ? u : u.url;
      if (s.includes("lb.drpc.org")) return jsonResp({ jsonrpc: "2.0", id: 1, result: "0x" });
      return s.includes("base-rpc.example") ? jsonResp({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) }) : emptyTronResponse();
    });
    expect((await runSync({ drpcApiKey: "drpc-key" })).result.itemCount).toBe(1);
    expect([fetchMock.mock.calls.some(([u]) => String(u).includes("lb.drpc.org")), fetchMock.mock.calls.some(([u]) => String(u).includes("base-rpc.example"))]).toEqual([true, true]);
  });

  it.each([
    [null, 0, false, "degraded"], [60, 0, false, "ok"], [60, 1, false, "degraded"],
    [60, 0, true, "degraded"], [60, 0, "exhausted", "degraded"],
    [7 * 86400, 0, false, "degraded"], [-86400, 0, false, "degraded"],
  ] as const)("retains partial progress; success=%s failures=%s peerPartial=%s grades %s", async (success, failures, peerPartial, status) => {
    const base = CONTRACT_CONFIGS[1];
    const peer = { ...base, configKey: "base-peer" };
    const now = Math.floor(Date.now() / 1000);
    CONTRACT_CONFIGS.push(peer);
    const db = makeDb(CONTRACT_CONFIGS.map((c) => ({
      config_key: c.configKey, last_block: c === base && success == null ? 0 : 19_950_000,
      last_succeeded_at: c === base && success == null ? null : now - (c === base ? success! : 60),
      consecutive_failures: c === base ? failures : 0,
      last_attempted_at: c.chain.chainId === "ethereum" ? 1 : 2,
    })));
    if (success == null) vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce(completeLogPage([], 20_000_000));
    vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce({
      logs: [], complete: false, scannedToBlock: 19_960_000, calls: 9, maxDepth: 3, failureReason: "provider-timeout",
    });
    if (peerPartial === true) vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce({ logs: [], complete: false, scannedToBlock: 19_960_000, calls: 9, maxDepth: 3 });
    if (peerPartial === "exhausted") vi.mocked(fetchAlchemyLogs).mockImplementationOnce(async (...args) => {
      if (args[5]) args[5].count = args[5].limit;
      return completeLogPage([], 20_000_000);
    });
    installFetch(emptyTronResponse);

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
    installFetch(emptyTronResponse);
    try {
      eth.events = [...prevEth, unbl];
      vi.mocked(fetchEvmLogsForTopicWithCompleteness)
        .mockResolvedValueOnce(completeEtherscanLogs([makeEvmLog({ blockNumber: "0xc8", transactionHash: "0x" + "fa".repeat(32) })]))
        .mockResolvedValueOnce(failedEtherscanLogs()).mockResolvedValue(completeEtherscanLogs());
      const db1 = makeDb(), r1 = await runSync({ db: db1 });
      expect(r1.meta).toMatchObject({ apiErrors: 1, eventsFetched: 1 });
      expect([findStateFinalization(db1, `ethereum-${ETH_USDC}`)?.binds[0], findStateFinalization(db1, `ethereum-${ETH_USDC}`)?.binds[11]]).toEqual([0, "missing_topic"]);
      eth.events = prevEth;

      base.events = [...prevBase, unbl];
      vi.mocked(fetchAlchemyLogs).mockClear();
      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(19_960_450);
      vi.mocked(fetchAlchemyLogs).mockImplementationOnce(async (_r, _a, _t, _f, _to, b) => { b.count = b.limit; return completeLogPage([], 19_960_000); });
      const db2 = makeDb(), r2 = await runSync({ db: db2 });
      expect([r2.result.status, vi.mocked(fetchAlchemyLogs).mock.calls.length, findStateFinalization(db2, `base-${BASE_USDC}`)?.binds[0], findStateFinalization(db2, `base-${BASE_USDC}`)?.binds[11]]).toEqual(["degraded", 1, 19_960_000, "quiet"]);
      expect(r2.meta).toMatchObject({ runtimeBudgetReached: true, subrequestBudgetReached: true });
      expect(vi.mocked(fetchAlchemyLogs).mock.calls[0]?.[2]).toEqual([{ index: 0, value: [BLACKLISTED_TOPIC, UNBLACKLISTED_TOPIC] }]);
      base.events = prevBase;

      vi.mocked(getAlchemyBlockNumber).mockResolvedValue(20_000_450);
      base.startBlock = 1_000_000;
      vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce(completeLogPage([], 1_049_999));
      const db3 = makeDb(), r3 = await runSync({ db: db3 });
      expect(r3.result.status).toBe("degraded");
      expect(r3.meta).toMatchObject({ producerSnapshotSkipped: false, producerSummarySnapshot: true, reason: "blacklist-source-coverage-incomplete", configLag: { [base.configKey]: { frontier: 1_049_999, safeHead: 20_000_000, lag: 18_950_001 } } });
      expect(r3.meta.coverageFailureConfigs).toContainEqual({ configKey: base.configKey, outcome: "incomplete", cursorKind: "evm_block", frontier: 1_049_999, safeHead: 20_000_000, lag: 18_950_001, samples: ["behind-safe-head"] });
      expect(r3.meta.coverageFailureConfigs.length).toBeLessThanOrEqual(6);
      const baseCall = vi.mocked(fetchAlchemyLogs).mock.calls.filter((c) => c[1] === BASE_USDC).at(-1);
      expect([baseCall?.[3], baseCall?.[4], findStateFinalization(db3, `base-${BASE_USDC}`)?.binds[0]]).toEqual([1_000_000, 1_049_999, 1_049_999]);
    } finally { eth.events = prevEth; base.events = prevBase; base.startBlock = prevStart; }
  });

  it("accumulates 3-shard coverage across the full roster and resets on generation rotation", async () => {
    const peers = [2, 3].map((i) => ({ ...CONTRACT_CONFIGS[1], configKey: `base-s${i}`, contractAddress: `0x${String(i).repeat(40)}` }));
    CONTRACT_CONFIGS.push(...peers);
    const { sqlite, db } = sqliteFixtures.open();
    sqlite.function("unixepoch", () => Math.floor(Date.now() / 1000));
    vi.mocked(batchExecute).mockImplementation((await vi.importActual<typeof import("../../lib/db")>("../../lib/db")).batchExecute);
    vi.mocked(getChainRpc).mockImplementation((_r, id) => id === "base" || id === "ethereum" ? { ...baseChainRpcConfig(), chainId: id } : undefined);
    const t0 = Math.floor(Date.now() / 1000), prior = t0 - 3600;
    const seed = sqlite.prepare("INSERT INTO blacklist_sync_state (config_key,last_block,cursor_value,cursor_kind,attempt_generation,last_attempted_at,last_succeeded_at) VALUES (?,?,?,?,1,?,?)");
    for (const c of CONTRACT_CONFIGS) {
      const cur = c.chain.type === "tron" ? (t0 - 1800) * 1000 : c.chain.chainId === "base" ? 19_950_000 : 100;
      seed.run(c.configKey, cur, cur, c.chain.type === "tron" ? "tron_timestamp_ms" : "evm_block", prior, prior);
    }
    vi.mocked(fetchEvmLogsForTopicWithCompleteness).mockImplementation(async (_c, _a, _t, _k, _f, to) => completeLogPage([], to));
    vi.mocked(fetchAlchemyLogs).mockImplementation(async (_r, _a, _t, _f, to) => completeLogPage([], to));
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
