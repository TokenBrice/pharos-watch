import { matchRows } from "@shared/test-utils/mock-d1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { insertBlacklistRows } from "../persistence";
import { makePendingBlacklistRow } from "./balance.test-support";


vi.mock("../../../lib/fetch-retry", () => ({
  fetchJsonWithRetry: vi.fn(),
}));

import {
  backfillAmounts,
  enrichRowBalances,
  extractDestroyAmountFromReceiptLogs,
} from "../../../lib/blacklist/amount-recovery";
import { fetchJsonWithRetry } from "../../../lib/fetch-retry";
import { parseEvmLogsWithCoverage } from "../evm-source";
import { shouldSuppressAsMirrorZero } from "../../../lib/blacklist/shared";
import {
  mockD1 as createMockD1,
  type MockD1Options,
  type MockTableConfig,
} from "@shared/test-utils/mock-d1";
import type { BlacklistRow } from "../../../lib/blacklist/shared";
import { CONTRACT_CONFIGS, type ContractEventConfig } from "../../../lib/blacklist-contracts";
import {
  createBlacklistRunBudget,
  createCappedBlacklistSubrequestBudget,
  type BlacklistRunBudget,
} from "../../../lib/blacklist/run-budget";
import {
  BLACKLIST_DERIVED_GENERATION_KEY,
  BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
} from "../../../lib/blacklist-cache-keys";
import { captureBlacklistSummaryFence } from "../../../lib/blacklist-cache-invalidation";
import { backfillBlacklistHistoricalUsdFromD1 } from "../../../lib/blacklist/d1-historical-usd";
import { loadEventTimePriceContextBatch, resolveEventTimePrice } from "../../../lib/event-time-price";
import { repairHistoricalBlacklistUsdPrices } from "../../../../scripts/backfills/backfill-blacklist-historical-usd";

const DEFAULT_BLACKLIST_AMOUNT_D1_TABLES: MockTableConfig[] = [
  { match: "blacklist-amount-repair-queue-enqueue", rows: [] },
  { match: "blacklist-amount-repair-queue-reconcile-resolved", rows: [] },
  { match: "amount_attempt_count = COALESCE", rows: [], runMeta: { changes: 1 } },
  { match: "amount_native = ?, amount_usd_at_event", rows: [], runMeta: { changes: 1 } },
  { match: "blacklist-amount-repair-queue-finish", rows: [] },
];

function mockD1(tables: MockTableConfig[] = [], options: MockD1Options = {}) {
  return createMockD1([...tables, ...DEFAULT_BLACKLIST_AMOUNT_D1_TABLES], options);
}
function configChain(chainId: string) {
  const config = CONTRACT_CONFIGS.find((c) => c.chain.chainId === chainId);
  if (!config) throw new Error(`Missing test chain config: ${chainId}`);
  return config.chain;
}
function makeConfig(): ContractEventConfig {
  return {
    stablecoin: "USDC", stablecoinId: "usdc-circle", chain: configChain("ethereum"),
    contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6,
    events: [{ signature: "Blacklisted(address)", eventType: "blacklist", topicHash: "0x00", hasAmount: false, addressTopicIndex: 1 }],
    configKey: "USDC:ethereum",
  };
}
const makeDestroyConfig = (): ContractEventConfig => ({
  ...makeConfig(),
  events: [{ signature: "DestroyedBlackFunds(address,uint256)", eventType: "destroy", topicHash: "0xdestroy", hasAmount: true }],
});
const word = (v: string) => v.replace(/^0x/, "").padStart(64, "0");
const amountWord = (raw: bigint) => raw.toString(16).padStart(64, "0");
const ADDR1 = "0x1111111111111111111111111111111111111111", ADDR2 = "0x2222222222222222222222222222222222222222";
const XFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", ZERO_TOPIC = "0x" + "0".repeat(64);
const makeRow = (overrides: Partial<BlacklistRow> = {}): BlacklistRow => ({
  id: "row-1", stablecoin: "USDC", chain: "Ethereum", chain_id: "ethereum",
  address: ADDR1, event_type: "blacklist", block_number: 100, tx_hash: "0xabc",
  log_index: 0, timestamp: 1_700_000_000, amount_native: null, amount_usd_at_event: null, amount_source: null,
  amount_status: null, amount_attempt_count: 0, amount_last_attempted_at: null, amount_last_error_class: null,
  amount_last_provider: null, ...overrides,
} as BlacklistRow);
const makeRunBudget = (overrides: Partial<BlacklistRunBudget> = {}): BlacklistRunBudget => ({
  subrequestBudget: { count: 0, limit: 1 }, deadlineMs: Date.now() + 10_000, minimumConfigWindowMs: 0, ...overrides,
});
const noopLimiter = async <T>(fn: () => Promise<T>) => fn();
const throwLimiter = async () => { throw new Error("provider should not be called"); };

const recoveryConfig = CONTRACT_CONFIGS.find((candidate) =>
  candidate.stablecoin === "USDT" && candidate.chain.chainId === "ethereum")!;
const pendingDestroy = (id: string, extra: Record<string, unknown> = {}) => makePendingBlacklistRow({
  id, stablecoin: "USDT", chain_id: "ethereum", event_type: "destroy",
  config_key: recoveryConfig.configKey, contract_address: recoveryConfig.contractAddress, address: ADDR1, ...extra,
});

function receiptResponse(amount: number | null) {
  return {
    response: new Response(null, { status: 200 }),
    body: { result: { logs: amount == null ? [] : [{
      address: recoveryConfig.contractAddress,
      topics: [recoveryConfig.events.find((event) => event.eventType === "destroy")!.topicHash],
      data: "0x" + word(ADDR1) + amountWord(BigInt(amount) * 1_000_000n),
      blockNumber: "0x64", transactionHash: "0xabc", logIndex: "0x1", timeStamp: "0x65000000",
    }] } },
  };
}

const sqliteFixtures = createLatestSchemaFixtureTracker();
afterEach(() => sqliteFixtures.closeAll());

const runBackfill = (db: D1Database) => backfillAmounts(db, null, noopLimiter, makeRunBudget());

describe("enrichRowBalances", () => {
  it.each([
    { rows: 10, count: 751, limit: 900, attempted: 0 },
    { rows: 520, count: 0, limit: 10_000, attempted: 500 },
  ])("keeps destroy repair inside the shared reserve and total row ceiling: $attempted", async ({ rows, count, limit, attempted }) => {
    const { db, sqlite } = sqliteFixtures.open();
    await insertBlacklistRows(db, Array.from({ length: rows }, (_, i) => pendingDestroy(`destroy-${i}`)));
    vi.mocked(fetchJsonWithRetry).mockReset().mockResolvedValue(receiptResponse(25));

    const result = await backfillAmounts(db, null, noopLimiter, makeRunBudget({ subrequestBudget: { count, limit } }));
    expect(result).toMatchObject({ runtimeBudgetReached: false, attempted, resolved: attempted });
    expect(fetchJsonWithRetry).toHaveBeenCalledTimes(attempted);
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.every(([, , retries]) => retries === 0)).toBe(true);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM blacklist_amount_repair_queue WHERE status = 'pending'").get())
      .toEqual({ n: rows - attempted });
  });

  it("caps multi-call EVM proofs at 2,600 without charging a failed attempt or spending post-EVM reserve", async () => {
    const { db, sqlite } = sqliteFixtures.open();
    const txHash = `0x${"ab".repeat(32)}`;
    const rowId = `ethereum-${txHash}-0x5`;
    await insertBlacklistRows(db, [makePendingBlacklistRow({
      id: rowId, stablecoin: "USDT", chain_id: "ethereum", event_type: "blacklist",
      config_key: recoveryConfig.configKey, contract_address: recoveryConfig.contractAddress,
      address: ADDR1, tx_hash: txHash, block_number: 100,
    })]);
    vi.mocked(fetchJsonWithRetry).mockReset().mockResolvedValue({
      response: new Response(null, { status: 200 }),
      body: { status: "1", message: "OK", result: `0x${(100_000000n).toString(16).padStart(64, "0")}` },
    });
    const parentBudget = makeRunBudget({ subrequestBudget: { count: 2_599, limit: 3_000 } });
    const evmBudget: BlacklistRunBudget = {
      ...parentBudget,
      subrequestBudget: createCappedBlacklistSubrequestBudget(parentBudget.subrequestBudget, 2_600),
    };
    const result = await backfillAmounts(db, "test-key", noopLimiter, evmBudget, undefined, { attemptSubrequestLimit: 2_600 });
    expect(result).toEqual({ runtimeBudgetReached: false, attempted: 0, resolved: 0, retried: 0, unrecoverable: 0 });
    expect([vi.mocked(fetchJsonWithRetry).mock.calls.length, parentBudget.subrequestBudget.count, parentBudget.subrequestBudget.limit - parentBudget.subrequestBudget.count])
      .toEqual([1, 2_600, 400]);
    expect(sqlite.prepare("SELECT amount_status, amount_attempt_count, amount_last_error_class FROM blacklist_events WHERE id = ?").get(rowId))
      .toEqual({ amount_status: "recoverable_pending", amount_attempt_count: 0, amount_last_error_class: null });
    expect(sqlite.prepare("SELECT status, attempt_count FROM blacklist_amount_repair_queue WHERE event_id = ?").get(rowId))
      .toEqual({ status: "pending", attempt_count: 0 });
  });

  it.each([
    [10, "resolved"], [null, "resolved"], [10, "suppressed"], [null, "suppressed"],
  ] as const)("rejects stale recovery %s after an operator %s generation", async (providerAmount, mutation) => {
    const { db, sqlite } = sqliteFixtures.open();
    await insertBlacklistRows(db, [pendingDestroy("raced")]);
    let resume!: (value: number | null) => void;
    let selected!: () => void;
    const providerStarted = new Promise<void>((resolve) => { selected = resolve; });
    vi.mocked(fetchJsonWithRetry).mockImplementationOnce(async () => {
      selected();
      return receiptResponse(await new Promise<number | null>((resolve) => { resume = resolve; }));
    });
    const pending = runBackfill(db);
    await providerStarted;
    sqlite.prepare(mutation === "suppressed"
      ? "UPDATE blacklist_events SET suppression_reason = 'operator-suppressed' WHERE id = 'raced'"
      : "UPDATE blacklist_events SET amount_native = 777, amount_usd_at_event = 777, amount_status = 'resolved', provenance_source = 'operator-verified', provenance_observed_at = 123, amount_attempt_count = 8 WHERE id = 'raced'").run();
    const operatorRow = sqlite.prepare("SELECT * FROM blacklist_events WHERE id = 'raced'").get();
    const queueRow = sqlite.prepare("SELECT * FROM blacklist_amount_repair_queue WHERE event_id = 'raced'").get();
    resume(providerAmount);
    expect(await pending).toMatchObject({ attempted: 0, resolved: 0, retried: 0, unrecoverable: 0 });
    expect(sqlite.prepare("SELECT * FROM blacklist_events WHERE id = 'raced'").get()).toEqual(operatorRow);
    expect(sqlite.prepare("SELECT * FROM blacklist_amount_repair_queue WHERE event_id = 'raced'").get()).toEqual(queueRow);
  });

  it.each([false, true])("repairs an unchanged null or legacy-zero generation (legacy=%s)", async (legacy) => {
    const { db, sqlite } = sqliteFixtures.open();
    await insertBlacklistRows(db, [pendingDestroy("eligible", {
      amount_native: legacy ? 0 : null, amount_source: legacy ? "derived" : "unavailable",
      amount_status: legacy ? "resolved" : "recoverable_pending",
    })]);
    vi.mocked(fetchJsonWithRetry).mockResolvedValue(receiptResponse(25));
    expect(await runBackfill(db)).toMatchObject({ attempted: 1, resolved: 1, retried: 0 });
    expect(sqlite.prepare("SELECT amount_native, amount_status FROM blacklist_events WHERE id = 'eligible'").get())
      .toEqual({ amount_native: 25, amount_status: "resolved" });
    expect(sqlite.prepare("SELECT status, attempt_count FROM blacklist_amount_repair_queue WHERE event_id = 'eligible'").get())
      .toEqual({ status: "resolved", attempt_count: 1 });
  });

  beforeEach(() => {
    vi.mocked(fetchJsonWithRetry).mockReset().mockResolvedValue(null);
  });

  it("keeps EURC mirror-zero suppression explicit", () => {
    expect(shouldSuppressAsMirrorZero("EURC", "blacklist", 0, "event")).toBe(true);
    expect(shouldSuppressAsMirrorZero("EURC", "blacklist", 0, "historical_balance")).toBe(false);
    expect(shouldSuppressAsMirrorZero("EURC", "blacklist", 0, "derived")).toBe(false);
    expect(shouldSuppressAsMirrorZero("EURC", "destroy", 0, "event")).toBe(false);
    expect(shouldSuppressAsMirrorZero("USDC", "blacklist", 0, "event")).toBe(false);
  });

  it.each([
    [0, "incoming"], [100, "outgoing"],
  ] as const)("proves EURC freeze amounts after same-block %s balance / %s transfer", async (priorBalance, direction) => {
    const config = CONTRACT_CONFIGS.find((c) => c.stablecoin === "EURC" && c.chain.chainId === "ethereum")!;
    const identity = { blockNumber: "0x64", transactionHash: "0x" + "ab".repeat(32), timeStamp: "0x65000000" };
    const transfer = {
      ...identity, address: config.contractAddress, logIndex: "0x0",
      topics: [XFER_TOPIC, "0x" + word(direction === "incoming" ? ADDR2 : ADDR1), "0x" + word(direction === "incoming" ? ADDR1 : ADDR2)],
      data: "0x" + amountWord(50_000000n),
    };
    const rows = parseEvmLogsWithCoverage(config, [transfer, {
      ...identity, address: config.contractAddress, logIndex: "0x1",
      topics: [config.events.find((e) => e.eventType === "blacklist")!.topicHash, "0x" + word(ADDR1)],
      data: "0x",
    }]).rows;
    vi.mocked(fetchJsonWithRetry).mockImplementation(async (url) => {
      const params = new URL(String(url)).searchParams;
      const balance = params.get("tag") === "0x63" ? priorBalance : 50;
      const result = params.get("action") === "eth_call"
        ? "0x" + amountWord(BigInt(balance) * 1_000_000n)
        : (params.has("topic1") ? transfer.topics[1] === params.get("topic1")
          : transfer.topics[2] === params.get("topic2")) ? [transfer] : [];
      return { response: new Response(null, { status: 200 }), body: { status: "1", message: "OK", result } };
    });
    expect(await enrichRowBalances({
      rows, config, etherscanApiKey: "test-key", etherscanLimiter: noopLimiter,
      runBudget: makeRunBudget({ subrequestBudget: { count: 0, limit: 4 } }),
    })).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amount_native: 50, amount_usd_at_event: null, amount_source: "historical_balance",
      amount_status: "resolved", amount_last_error_class: null, suppression_reason: null,
    });
    expect(fetchJsonWithRetry).toHaveBeenCalledTimes(4);
  });

  it.each([[0, "incoming"], [100, "outgoing"]] as const)("does not attribute same-block transfers to an amountless wipe (prior balance %s, %s)", async (priorBalance, direction) => {
    const config = CONTRACT_CONFIGS.find((c) => c.stablecoin === "PYUSD" && c.chain.chainId === "ethereum")!;
    const identity = { blockNumber: "0x64", transactionHash: "0x" + "ab".repeat(32), timeStamp: "0x65000000" };
    const logs = [{
      ...identity, address: config.contractAddress, logIndex: "0x0",
      topics: [XFER_TOPIC, "0x" + word(direction === "incoming" ? ADDR2 : ADDR1), direction === "incoming" ? "0x" + word(ADDR1) : ZERO_TOPIC],
      data: "0x" + amountWord(50_000000n),
    }, {
      ...identity, address: config.contractAddress, logIndex: "0x1",
      topics: [config.events.find((e) => e.eventType === "destroy")!.topicHash, "0x" + word(ADDR1)],
      data: "0x",
    }];
    const rows = parseEvmLogsWithCoverage(config, logs).rows;
    vi.mocked(fetchJsonWithRetry).mockImplementation(async (url) => ({
      response: new Response(null, { status: 200 }),
      body: { result: String(url).includes("eth_getTransactionReceipt")
        ? { logs } : "0x" + amountWord(BigInt(priorBalance) * 1_000_000n) },
    }));
    await enrichRowBalances({ rows, config, etherscanApiKey: null, etherscanLimiter: noopLimiter, runBudget: makeRunBudget() });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: "destroy", amount_native: null, amount_source: "unavailable", amount_last_error_class: "event_time_unproven" });
    expect(fetchJsonWithRetry).toHaveBeenCalledTimes(1);
  });

  it("excludes Tron rows from the EVM recovery query", async () => {
    const db = mockD1([matchRows("FROM blacklist_events")]);
    await backfillAmounts(db, null, noopLimiter, makeRunBudget());
    expect(db.getHistory().find((e) => e.sql.includes("blacklist-amount-recovery-evm-candidates"))?.sql).toContain("chain_id != 'tron'");
  });

  it("leaves historical Tron event amounts unresolved", async () => {
    const row = makeRow({ chain_id: "tron", address: "TBlacklisted", amount_source: "unavailable", amount_status: "recoverable_pending" });
    const config: ContractEventConfig = { ...makeConfig(), stablecoin: "USDT", stablecoinId: "usdt-tether", chain: configChain("tron"), contractAddress: "TRONCONTRACT", configKey: "USDT:tron" };
    expect(await enrichRowBalances({ rows: [row], config, etherscanApiKey: null, etherscanLimiter: noopLimiter, runBudget: makeRunBudget() })).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
    expect(row).toMatchObject({ amount_native: null, amount_usd_at_event: null, amount_source: "unavailable", amount_status: "recoverable_pending" });
  });

  it("values rows that already have native amounts without provider calls", async () => {
    const rows = [makeRow({ amount_native: 12.5 })];
    expect(await enrichRowBalances({ rows, config: makeConfig(), etherscanApiKey: null, etherscanLimiter: throwLimiter, runBudget: makeRunBudget() })).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
    expect(rows[0].amount_usd_at_event).toBe(12.5);
  });

  it("leaves rows retryable when the runtime budget is exhausted without provider calls", async () => {
    const rows = [makeRow()];
    expect(await enrichRowBalances({ rows, config: makeConfig(), etherscanApiKey: null, etherscanLimiter: throwLimiter, runBudget: makeRunBudget({ deadlineMs: Date.now() - 1 }) })).toEqual({ attempted: 0, succeeded: 0, failed: 0 });
    expect([rows[0].amount_attempt_count, rows[0].amount_last_error_class, rows[0].amount_last_provider]).toEqual([0, null, null]);
  });

  it("rethrows provider aborts instead of marking amount recovery as failed", async () => {
    vi.mocked(fetchJsonWithRetry).mockRejectedValue(new DOMException("aborted", "AbortError"));
    await expect(enrichRowBalances({
      rows: [makeRow({ event_type: "destroy" })], config: makeDestroyConfig(), etherscanApiKey: null,
      etherscanLimiter: noopLimiter, runBudget: makeRunBudget({ subrequestBudget: { count: 0, limit: 10 } }),
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps EURC native/USD amounts unavailable with ambiguous event identity, regardless of current quotes", async () => {
    const { db, sqlite } = sqliteFixtures.open();
    const config = CONTRACT_CONFIGS.find((candidate) => candidate.stablecoin === "EURC" && candidate.chain.chainId === "ethereum")!;
    await insertBlacklistRows(db, [makePendingBlacklistRow({
      id: "eurc-unproved", stablecoin: "EURC", chain_id: "ethereum",
      config_key: config.configKey, contract_address: config.contractAddress,
    })]);
    vi.mocked(fetchJsonWithRetry).mockResolvedValue({
      response: new Response(null, { status: 200 }), body: { result: "0x989680" },
    });
    const result = await runBackfill(db);
    expect(result).toMatchObject({ attempted: 1, resolved: 0, retried: 0, unrecoverable: 1 });
    expect(sqlite.prepare(`SELECT amount_native, amount_usd_at_event, amount_status, suppression_reason,
      amount_last_error_class FROM blacklist_events WHERE id = 'eurc-unproved'`).get()).toEqual({
      amount_native: null, amount_usd_at_event: null, amount_status: "permanently_unavailable",
      suppression_reason: null, amount_last_error_class: "event_time_unreconciled",
    });
    expect(fetchJsonWithRetry).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT status FROM blacklist_amount_repair_queue WHERE event_id = 'eurc-unproved'").get())
      .toEqual({ status: "unrecoverable" });
    expect(await runBackfill(db))
      .toMatchObject({ attempted: 0 });
  });

  it("keeps a transient destroy receipt failure retryable behind older untouched rows", async () => {
    const { db, sqlite } = sqliteFixtures.open();
    await insertBlacklistRows(db, [makePendingBlacklistRow({
      id: "destroy-transient", stablecoin: "USDT", chain_id: "ethereum", event_type: "destroy",
      config_key: recoveryConfig.configKey, contract_address: recoveryConfig.contractAddress,
    })]);
    vi.mocked(fetchJsonWithRetry).mockResolvedValue(receiptResponse(null));
    expect(await runBackfill(db))
      .toMatchObject({ attempted: 1, retried: 1, unrecoverable: 0 });
    expect(sqlite.prepare("SELECT amount_status FROM blacklist_events WHERE id = 'destroy-transient'").get())
      .toEqual({ amount_status: "provider_failed" });
    expect(sqlite.prepare("SELECT status FROM blacklist_amount_repair_queue WHERE event_id = 'destroy-transient'").get())
      .toEqual({ status: "retry" });
    sqlite.exec("UPDATE blacklist_amount_repair_queue SET available_at = 0");
    await insertBlacklistRows(db, [pendingDestroy("older-untouched", { timestamp: 1 })]);
    // One subrequest admits one row: the due retry must not outrank the older first attempt.
    expect(await runBackfill(db)).toMatchObject({ attempted: 1 });
    expect(sqlite.prepare("SELECT event_id, attempt_count FROM blacklist_amount_repair_queue ORDER BY event_id").all())
      .toEqual([{ event_id: "destroy-transient", attempt_count: 1 }, { event_id: "older-untouched", attempt_count: 1 }]);
  });

  it("honors a smaller repair limit for the post-scan maintenance tail", async () => {
    const candidates = Array.from({ length: 10 }, (_, i) => ({
      id: `row-${i}`, chain_id: "ethereum", event_type: "blacklist", address: `0x${(i + 1).toString(16).padStart(40, "0")}`,
      block_number: 100, stablecoin: "USDC", tx_hash: `0x${i}`, config_key: null, contract_address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      amount_attempt_count: 0, amount_last_attempted_at: null, amount_last_error_class: null, amount_last_provider: null, amount_source: "unavailable", queue_attempt_count: 0,
    }));
    const db = mockD1([{ match: "blacklist-amount-recovery-evm-candidates", rows: candidates }]);
    expect(await backfillAmounts(db, null, noopLimiter, makeRunBudget({ subrequestBudget: { count: 0, limit: 100 } }), undefined, { maxRows: 10 }))
      .toEqual({ runtimeBudgetReached: false, attempted: 10, resolved: 0, retried: 0, unrecoverable: 10 });
    expect(db.getHistory().find((e) => e.sql.includes("blacklist-amount-recovery-evm-candidates"))?.binds).toEqual([3, "[]", 10]);
  });

  it("marks exhausted legacy derived-zero rows permanently unavailable when config cannot be resolved", async () => {
    const { db, sqlite } = sqliteFixtures.open();
    await insertBlacklistRows(db, [makePendingBlacklistRow({
      id: "missing-config", stablecoin: "USDC", chain_id: "ethereum",
      config_key: "missing", contract_address: null, amount_native: 0,
      amount_source: "derived", amount_status: "resolved", amount_attempt_count: 2,
    })]);
    const result = await runBackfill(db);
    expect(result).toMatchObject({ attempted: 1, unrecoverable: 1, resolved: 0 });
    expect(sqlite.prepare(`SELECT amount_native, amount_status, amount_attempt_count, amount_last_error_class
      FROM blacklist_events WHERE id = 'missing-config'`).get()).toEqual({
      amount_native: 0, amount_status: "permanently_unavailable", amount_attempt_count: 3,
      amount_last_error_class: "ambiguous_config",
    });
  });

  it("stops retrying exhausted legacy derived-zero rows after the final failed recovery attempt", async () => {
    const { db, sqlite } = sqliteFixtures.open();
    await insertBlacklistRows(db, [makePendingBlacklistRow({
      id: "exhausted", stablecoin: "USDC", chain_id: "ethereum", config_key: null,
      contract_address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      amount_native: 0, amount_source: "derived", amount_status: "resolved", amount_attempt_count: 2,
    })]);
    expect(await runBackfill(db))
      .toMatchObject({ attempted: 1, unrecoverable: 1 });
    expect(sqlite.prepare(`SELECT amount_native, amount_status, amount_attempt_count, amount_last_error_class
      FROM blacklist_events WHERE id = 'exhausted'`).get()).toEqual({
      amount_native: 0, amount_status: "permanently_unavailable", amount_attempt_count: 3,
      amount_last_error_class: "event_time_unreconciled",
    });
    expect(sqlite.prepare("SELECT status, attempt_count FROM blacklist_amount_repair_queue WHERE event_id = 'exhausted'").get())
      .toEqual({ status: "unrecoverable", attempt_count: 1 });
    expect(await runBackfill(db))
      .toMatchObject({ attempted: 0, unrecoverable: 0 });
  });

  it("selects destroy receipt amounts for the intended affected address", () => {
    const config = makeDestroyConfig(), base = { address: config.contractAddress, topics: ["0xdestroy"], blockNumber: "0x1", timeStamp: "0x1", transactionHash: "0xtx" };
    expect(extractDestroyAmountFromReceiptLogs(config, [
      { ...base, data: "0x" + word(ADDR2) + amountWord(999_000000n), logIndex: "0x0" },
      { ...base, data: "0x" + word(ADDR1) + amountWord(123_000000n), logIndex: "0x1" },
    ], ADDR1)).toBe(123);
  });

  it("uses an explicit destroy quantity after a transfer, not the transfer quantity", () => {
    const config = makeDestroyConfig(), identity = { blockNumber: "0x64", transactionHash: "0xabc", timeStamp: "0x65000000" };
    const logs = [{
      ...identity, address: config.contractAddress, logIndex: "0x0",
      topics: [XFER_TOPIC, "0x" + word(ADDR1), ZERO_TOPIC], data: "0x" + amountWord(20_000000n),
    }, { ...identity, address: config.contractAddress, logIndex: "0x1", topics: ["0xdestroy"], data: "0x" + word(ADDR1) + amountWord(30_000000n) }];
    expect(extractDestroyAmountFromReceiptLogs(config, logs, ADDR1)).toBe(30);
    expect(extractDestroyAmountFromReceiptLogs(config, [logs[0]], ADDR1)).toBeNull();
    expect(extractDestroyAmountFromReceiptLogs(config, [...logs, { ...logs[1], logIndex: "0x2", data: "0x" + word(ADDR1) + amountWord(40_000000n) }], ADDR1)).toBeNull();
  });

  it.each([false, true])("rejects malformed destroy address padding with indexed=%s", (indexed) => {
    const config = makeDestroyConfig(), malformed = "f".repeat(24) + ADDR1.slice(2);
    expect(extractDestroyAmountFromReceiptLogs(config, [{
      address: config.contractAddress, topics: indexed ? ["0xdestroy", "0x" + malformed] : ["0xdestroy"],
      data: "0x" + (indexed ? "" : malformed) + amountWord(123_000000n),
      blockNumber: "0x1", timeStamp: "0x1", transactionHash: "0xtx", logIndex: "0x0",
    }], ADDR1)).toBeNull();
  });

  it("treats short destroy amount data as unresolved instead of zero", () => {
    const config = makeDestroyConfig();
    expect(extractDestroyAmountFromReceiptLogs(config, [{
      address: config.contractAddress, topics: ["0xdestroy"], data: "0x" + word(ADDR1),
      blockNumber: "0x1", timeStamp: "0x1", transactionHash: "0xtx", logIndex: "0x0",
    }], ADDR1)).toBeNull();
  });

  it("recovers 6-dec PYUSD wipe amount from live Ethereum tx 0x2e681c28 (1,850 PYUSD)", () => {
    const config = CONTRACT_CONFIGS.find((c) => c.stablecoinId === "pyusd-paypal" && c.chain.chainId === "ethereum")!;
    const txHash = "0x2e681c28be34192d1744ca8647c6e20a1cb38e39ed2407fd7beda2a315d984f7", victim = "0x7d01ef362822856c1e1d094f6a4b0c1b08256a85";
    const victimTopic = "0x0000000000000000000000007d01ef362822856c1e1d094f6a4b0c1b08256a85", raw1850 = "0x000000000000000000000000000000000000000000000000000000006e44c280";
    const base = { address: config.contractAddress, blockNumber: "0x16b2742", transactionHash: txHash };
    const logs = [
      { ...base, topics: ["0xfc5960f1c5a5d2b60f031bf534af053b1bf7d9881989afaeb8b1d164db23aede", victimTopic], data: "0x", logIndex: "0x69" },
      { ...base, topics: ["0x1b7e18241beced0d7f41fbab1ea8ed468732edbcb74ec4420151654ca71c8a63", victimTopic], data: raw1850, logIndex: "0x6a" },
      { ...base, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", victimTopic, "0x" + "0".repeat(64)], data: raw1850, logIndex: "0x6b" },
    ];
    expect(extractDestroyAmountFromReceiptLogs(config, logs, victim, { id: `ethereum-${txHash}-0x69`, event_type: "destroy", address: victim, block_number: 23_799_618, tx_hash: txHash })).toBe(1850);
  });
});

describe("blacklist historical event-time USD valuation", () => {
  const DAY = 86_400;
  const seed = (db: D1Database, id: string, coin: string, amt: number, ts: number, sup: string | null = null) =>
    db.prepare(`INSERT INTO blacklist_events (id,stablecoin,chain_id,chain_name,event_type,address,amount_native,amount_usd_at_event,amount_source,amount_status,tx_hash,block_number,timestamp,explorer_tx_url,explorer_address_url,methodology_version,suppression_reason) VALUES (?,?,'ethereum','Ethereum','blacklist','0x1111111111111111111111111111111111111111',?,NULL,'historical_balance','resolved',?,100,?,'https://etherscan.io/tx/0x1','https://etherscan.io/address/0x1','3.8',?)`)
      .bind(id, coin, amt, `0x${id.replace(/[^a-f0-9]/gi, "").padEnd(64, "a").slice(0, 64)}`, ts, sup).run();

  it("values gold/EUR/NAV rows within ±86,400s, rejects stale/future fail-closed, and rotates derived cache only on updates", async () => {
    const { db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000), ts = now - 10 * DAY, day = Math.floor(ts / DAY) * DAY;
    for (const [id, c, a, t] of [["paxg-ok", "PAXG", 2.5, ts], ["eurc-ok", "EURC", 1000, ts], ["susde-ok", "SUSDE", 500, ts], ["paxg-stale", "PAXG", 1, ts - 3 * DAY], ["eurc-future", "EURC", 100, now + 3600]] as const) await seed(db, id, c, a, t);
    await db.prepare(`INSERT INTO supply_history (stablecoin_id,snapshot_date,circulating_usd,price,price_observed_at) VALUES ('paxg-paxos',?,1e6,2650,?),('eurc-circle',?,1e6,1.08,?),('susde-ethena',?,1e6,1.15,?),('eurc-circle',?,1e6,1.09,?)`)
      .bind(day, ts - 3600, day, ts + DAY, day, ts, day + 12 * DAY, now + 7200).run();
    await db.prepare(`INSERT INTO cache (key,value,updated_at) VALUES (?,'{"token":"initial"}',?),(?,'{"generation":"initial","rosterFingerprint":"fp","spans":{}}',?),(?,'{"summary":true}',?)`)
      .bind(BLACKLIST_DERIVED_GENERATION_KEY, now, BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY, now, BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, now).run();

    const fence = await captureBlacklistSummaryFence(db);
    const budget = createBlacklistRunBudget({ subrequestLimit: 50, runtimeBudgetMs: 60_000, minimumConfigWindowMs: 0 });
    const prepare = vi.spyOn(db, "prepare");
    expect(await backfillBlacklistHistoricalUsdFromD1(db, budget, undefined, fence, { pageSize: 2 })).toEqual({ scanned: 5, updated: 3, unpriced: 2, runtimeBudgetReached: false });
    // Every page reads only its own days of price history.
    expect(prepare.mock.calls.flatMap(([sql]) => sql.includes("FROM supply_history") ? [/snapshot_date >= \? AND snapshot_date <= \?/.test(sql)] : [])).toEqual([true, true, true]);
    expect(budget.subrequestBudget.count).toBe(0);
    expect(fence.generation).not.toBe('{"token":"initial"}');

    const byId = Object.fromEntries(((await db.prepare("SELECT id,amount_usd_at_event FROM blacklist_events ORDER BY id ASC").all<{ id: string; amount_usd_at_event: number | null }>()).results ?? []).map((r) => [r.id, r.amount_usd_at_event]));
    expect([byId["paxg-ok"], byId["eurc-ok"], byId["susde-ok"], byId["paxg-stale"], byId["eurc-future"]]).toEqual([6625, 1080, 575, null, null]);

    await db.prepare("INSERT OR REPLACE INTO cache (key,value,updated_at) VALUES (?,'keep-progress',?)").bind(BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY, now).run();
    const genBefore = fence.generation;
    expect(await backfillBlacklistHistoricalUsdFromD1(db, budget, undefined, fence)).toEqual({ scanned: 2, updated: 0, unpriced: 2, runtimeBudgetReached: false });
    expect(fence.generation).toBe(genBefore);
    expect((await db.prepare("SELECT value FROM cache WHERE key=?").bind(BLACKLIST_EVENT_COVERAGE_PROGRESS_KEY).first<{ value: string }>())?.value).toBe("keep-progress");
  });

  it("enforces CAS guards, rejects stale price_cache fallback, and dry-run/applies chart repair", async () => {
    const { db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000), oldTs = now - 30 * DAY;
    await seed(db, "xaut-old", "XAUT", 10, oldTs);
    await seed(db, "xaut-suppressed", "XAUT", 5, now - 100, "circle_mirror_zero_balance");
    await db.prepare(`INSERT INTO price_cache (asset_id,price,updated_at,observed_at,observed_at_mode,source) VALUES ('xaut-tether',2700,?,?,'upstream','coingecko')`).bind(now, now - 60).run();

    const ctx = await loadEventTimePriceContextBatch(db, ["xaut-tether"], undefined, oldTs);
    expect(resolveEventTimePrice("xaut-tether", oldTs, ctx)).toBeNull();
    expect((await backfillBlacklistHistoricalUsdFromD1(db, createBlacklistRunBudget({ subrequestLimit: 10, runtimeBudgetMs: 60_000, minimumConfigWindowMs: 0 }))).updated).toBe(0);

    const sourceLoader = {
      loadCoinGecko: vi.fn(async () => ({ source: "repair:coingecko-market-chart-event-day:tether-gold", status: "available" as const, points: [{ timestamp: oldTs + 120, price: 2510 }] })),
      loadDefiLlama: vi.fn(async () => ({ source: "dl", status: "empty" as const, points: [] })),
    };
    const readUsd = async () => (await db.prepare("SELECT amount_usd_at_event FROM blacklist_events WHERE id='xaut-old'").first<{ amount_usd_at_event: number | null }>())?.amount_usd_at_event;
    expect(await repairHistoricalBlacklistUsdPrices(db, { stablecoin: "XAUT", sourceLoader })).toMatchObject({ dryRun: true, recovered: 1, updated: 0 });
    expect(await readUsd()).toBeNull();
    expect(await repairHistoricalBlacklistUsdPrices(db, { dryRun: false, stablecoin: "XAUT", sourceLoader })).toMatchObject({ dryRun: false, updated: 1 });
    expect(await readUsd()).toBeCloseTo(25_100, 6);
  });

  it("retries loadEventTimePriceContextBatch across D1 windows only with a deadline and aborts during sleep", async () => {
    const { db } = sqliteFixtures.open();
    const now = Math.floor(Date.now() / 1000), day = Math.floor(now / DAY) * DAY;
    await db.prepare("INSERT INTO supply_history (stablecoin_id,snapshot_date,circulating_usd,price,price_observed_at) VALUES ('xaut-tether',?,1e6,2610,?)").bind(day, now - 600).run();
    await db.prepare("INSERT INTO price_cache (asset_id,price,updated_at,observed_at,observed_at_mode,source) VALUES ('xaut-tether',2615,?,?,'upstream','coingecko')").bind(now, now - 60).run();
    const err = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    let fh = 0, fc = 0, hc = 0, cc = 0;
    const flakyDb = { ...db, prepare(sql: string) {
      const s = db.prepare(sql), ob = s.bind.bind(s);
      s.bind = (...a: unknown[]) => {
        const b = ob(...a), oa = b.all.bind(b);
        b.all = async () => {
          if (sql.includes("FROM supply_history")) { hc++; if (fh-- > 0) throw err; }
          if (sql.includes("FROM price_cache")) { cc++; if (fc-- > 0) throw err; }
          return oa();
        };
        return b;
      };
      return s;
    } } as unknown as D1Database;
    vi.useFakeTimers();
    try {
      fh = 1; fc = 1;
      const p1 = loadEventTimePriceContextBatch(flakyDb, ["xaut-tether"], undefined, now, now, { deadlineMs: Date.now() + 60_000 });
      await vi.advanceTimersByTimeAsync(5_000); expect([hc, cc]).toEqual([1, 0]);
      await vi.advanceTimersByTimeAsync(6_500); expect([hc, cc]).toEqual([2, 1]);
      await vi.advanceTimersByTimeAsync(5_000); expect(cc).toBe(1);
      await vi.advanceTimersByTimeAsync(6_500);
      expect(resolveEventTimePrice("xaut-tether", now, await p1)?.price).toBe(2615);
      expect([hc, cc]).toEqual([2, 2]);
      hc = 0; cc = 0; fh = 1; fc = 1;
      const p2 = loadEventTimePriceContextBatch(flakyDb, ["xaut-tether"], undefined, now, now);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(resolveEventTimePrice("xaut-tether", now, await p2)?.price).toBe(2615);
      expect([hc, cc]).toEqual([2, 2]);
      hc = 0; fh = 2;
      const ac = new AbortController();
      const rej = expect(loadEventTimePriceContextBatch(flakyDb, ["xaut-tether"], undefined, now, now, { signal: ac.signal, deadlineMs: Date.now() + 60_000 })).rejects.toThrow("caller-aborted");
      await vi.advanceTimersByTimeAsync(1_000); expect(hc).toBe(1);
      ac.abort(new Error("caller-aborted")); await rej; expect(hc).toBe(1);
    } finally { vi.useRealTimers(); }
  });
});
