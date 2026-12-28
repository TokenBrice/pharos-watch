import { afterEach, describe, expect, it, vi } from "vitest";
import { createBudget } from "../../../lib/evm-logs";
import type { ContractEventConfig } from "../../../lib/blacklist-contracts";
import { createBlacklistConfigBudget, type BlacklistRunBudget } from "../../../lib/blacklist/run-budget";
import { ethereumConfig, makeCacheRow } from "./balance.test-support";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";

vi.mock("../../../lib/blacklist-current-balances", () => ({
  upsertBlacklistCurrentBalance: vi.fn(),
}));

vi.mock("../../../lib/blacklist/balance-providers", () => ({
  fetchEvmTokenBalance: vi.fn(),
  fetchTronTokenCurrentBalance: vi.fn(),
}));

import {
  CURRENT_BALANCE_DEBT_PREFIX,
  MAX_SCAN_PHASE_BALANCE_CAPTURES,
  syncCurrentBalanceCacheForRows,
} from "../../../lib/blacklist/current-balance-cache";
import { upsertBlacklistCurrentBalance } from "../../../lib/blacklist-current-balances";
import { fetchEvmTokenBalance } from "../../../lib/blacklist/balance-providers";


const a7a5Config: ContractEventConfig = {
  configKey: "ethereum-0x6fa0be17e4bea2fcfa22ef89bf8ac9aab0ab0fc9",
  chain: ethereumConfig.chain,
  stablecoinId: "a7a5-old-vector",
  stablecoin: "A7A5",
  contractAddress: "0x6fa0be17e4bea2fcfa22ef89bf8ac9aab0ab0fc9",
  decimals: 6,
  events: [],
};

function makeContext() {
  const runBudget: BlacklistRunBudget = {
    subrequestBudget: createBudget(10),
    deadlineMs: Date.now() + 10_000,
    minimumConfigWindowMs: 0,
  };
  return {
    etherscanApiKey: null,
    drpcApiKey: null,
    trongridApiKey: null,
    etherscanLimiter: async <T>(fn: () => Promise<T>) => fn(),
    tronLimiter: async <T>(fn: () => Promise<T>) => fn(),
    runBudget,
  };
}

const fixtures = createLatestSchemaFixtureTracker();

function makePriceDb(price: number | null, updatedAt = Math.floor(Date.now() / 1000)): D1Database {
  const { sqlite, db } = fixtures.open();
  if (price != null) sqlite.prepare("INSERT INTO price_cache (asset_id, price, updated_at) VALUES (?, ?, ?)")
    .run("a7a5-old-vector", price, updatedAt);
  return db;
}


function syncEthereumRow(fields: Parameters<typeof makeCacheRow>[0]) {
  return syncCurrentBalanceCacheForRows(fixtures.open().db, ethereumConfig, [makeCacheRow(fields)], makeContext());
}

const pendingAmount = {
  amount_native: null, amount_usd_at_event: null,
  amount_source: "unavailable", amount_status: "recoverable_pending",
} as const;

function syncA7a5Row(db: D1Database, fields: Parameters<typeof makeCacheRow>[0]) {
  return syncCurrentBalanceCacheForRows(db, a7a5Config, [makeCacheRow({
    stablecoin: "A7A5",
    chain_id: "ethereum",
    ...pendingAmount,
    contract_address: a7a5Config.contractAddress,
    config_key: a7a5Config.configKey,
    event_signature: "Blacklisted(address)",
    ...fields,
  })], makeContext());
}

describe("syncCurrentBalanceCacheForRows", () => {
  const expectWrite = (fields: Partial<Parameters<typeof upsertBlacklistCurrentBalance>[1]>) =>
    expect(upsertBlacklistCurrentBalance).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(fields));
  const oneUpdate = {
    updated: 1,
    failed: 0,
    skippedDueBudget: 0,
    budgetExhausted: false,
    deferredToDebt: 0,
  } as const;

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    fixtures.closeAll();
  });

  it("preserves existing ledger rows on unblacklist events", async () => {
    const result = await syncEthereumRow({
      id: "1",
      event_type: "unblacklist",
      address: "0x111",
      ...pendingAmount,
      tx_hash: "0xtx",
      block_number: 1,
      timestamp: 10,
      event_signature: "RemovedBlackList(address)",
    });

    expect(result).toEqual({ ...oneUpdate, updated: 0, failed: 0 });
    expect(upsertBlacklistCurrentBalance).not.toHaveBeenCalled();
  });

  it("persists destroy-event amounts instead of deleting the ledger row", async () => {
    const result = await syncEthereumRow({
      id: "2",
      event_type: "destroy",
      address: "0x222",
      amount_native: 500,
      amount_usd_at_event: 500,
      amount_source: "event",
      amount_status: "resolved",
      tx_hash: "0xdestroy",
      block_number: 2,
      timestamp: 11,
      event_signature: "DestroyedBlackFunds(address,uint256)",
    });

    expect(result).toEqual(oneUpdate);
    expectWrite({
      stablecoin: "USDT",
      chainId: "ethereum",
      address: "0x222",
      configKey: ethereumConfig.configKey,
      contractAddress: ethereumConfig.contractAddress,
      amountNative: 500,
      amountUsd: 500,
      source: "destroy_event",
      status: "resolved",
    });
  });

  it("still refreshes blacklist rows from the latest token balance", async () => {
    vi.mocked(fetchEvmTokenBalance).mockResolvedValue(1250);

    const result = await syncEthereumRow({
      id: "3",
      address: "0x333",
      ...pendingAmount,
      tx_hash: "0xblacklist",
      block_number: 3,
      timestamp: 12,
    });

    expect(result).toEqual(oneUpdate);
    expect(fetchEvmTokenBalance).toHaveBeenCalledWith(
      ethereumConfig, expect.any(String), "latest", null, null,
      expect.any(Function), expect.any(Object), undefined, undefined, { maxRetries: 1, deadlineMs: expect.any(Number) },
    );
    expectWrite({
      address: "0x333",
      configKey: ethereumConfig.configKey,
      contractAddress: ethereumConfig.contractAddress,
      amountNative: 1250,
      amountUsd: 1250,
      source: "current_balance",
      status: "resolved",
    });
  });

  it("captures a same-batch blacklist snapshot before a later release", async () => {
    vi.mocked(fetchEvmTokenBalance).mockResolvedValue(875);

    const blacklistRow = makeCacheRow({
      id: "3c-blacklist",
      address: "0x333c",
      ...pendingAmount,
      tx_hash: "0xblacklist-transient",
      block_number: 3,
      timestamp: 12,
      methodology_version: "3.997",
    });
    const releaseRow = {
      ...blacklistRow,
      id: "3c-unblacklist",
      event_type: "unblacklist" as const,
      tx_hash: "0xunblacklist-transient",
      block_number: 4,
      timestamp: 13,
      event_signature: "RemovedBlackList(address)",
    };

    const result = await syncCurrentBalanceCacheForRows(
      fixtures.open().db,
      ethereumConfig,
      [releaseRow, blacklistRow],
      makeContext(),
    );

    expect(result).toEqual(oneUpdate);
    expect(fetchEvmTokenBalance).toHaveBeenCalledTimes(1);
    expectWrite({
      address: "0x333c",
      amountNative: 875,
      amountUsd: 875,
      source: "current_balance",
      status: "resolved",
    });
  });

  it.each(["INSERT OR IGNORE INTO cache", "DELETE FROM cache"])(
    "wakes %s from a D1 window wait when the run aborts", async (match) => {
      vi.useFakeTimers();
      try {
        let attempts = 0;
        const db = createSqliteD1(fixtures.open().sqlite, { onRun: (sql) => {
          if (!sql.includes(match)) return;
          attempts++;
          throw new Error("D1 DB is overloaded: consumed within a 10 second window");
        } });
        const run = new AbortController();
        const startedAt = Date.now();
        setTimeout(() => run.abort(new Error("run cancelled")), 1_000);
        const rows = ["1", "2"].map((id) => makeCacheRow({ id, event_type: "unblacklist", config_key: ethereumConfig.configKey }));
        const settled = syncCurrentBalanceCacheForRows(db, ethereumConfig, rows, { ...makeContext(), signal: run.signal })
          .then(() => null, (error: Error) => [error.message, Date.now() - startedAt]);
        await vi.runAllTimersAsync();
        expect(await settled).toEqual(["run cancelled", 1_000]);
        expect(attempts).toBe(1);
      } finally { vi.useRealTimers(); }
    });

  it("allocates the last request even with two configs queued", () => {
    const { runBudget } = makeContext();
    runBudget.subrequestBudget.count = 9;
    expect(createBlacklistConfigBudget(runBudget, { established: 1, onboarding: 0 }, true).subrequestBudget.limit).toBe(10);
  });

  it.each([
    [{ established: 10, onboarding: 6 }, false, 1_000 - 10 * 10 - 6 * 101],
    [{ established: 0, onboarding: 0 }, false, 1_000],
    [{ established: 0, onboarding: 19 }, false, 50],
    [{ established: 0, onboarding: 4 }, true, 200],
  ])("reserves the %j queue by config kind (onboarding=%s)", (queued, onboarding, allowance) => {
    const { runBudget } = makeContext();
    runBudget.subrequestBudget = createBudget(1_000);
    expect(createBlacklistConfigBudget(runBudget, queued, onboarding).subrequestBudget.limit).toBe(allowance);
  });

  it.each(["capture", "request", "mid-failover"] as const)("retains debt beyond the config %s cap", async (cap) => {
    const context = makeContext(), limit = MAX_SCAN_PHASE_BALANCE_CAPTURES;
    context.runBudget.subrequestBudget = createBudget(limit * 2);
    let calls = 0;
    vi.mocked(fetchEvmTokenBalance).mockImplementation(async () => {
      context.runBudget.subrequestBudget.count++;
      return cap === "mid-failover" && ++calls === limit ? null : 10;
    });
    const { sqlite, db } = fixtures.open();
    const rows = Array.from({ length: limit + 6 }, (_, i) => makeCacheRow({
      id: `cap-${i}`, address: `0x${(i + 1).toString(16).padStart(40, "0")}`, ...pendingAmount,
      tx_hash: `0xtx-cap-${i}`, block_number: i + 1, timestamp: 20 + i,
    }));
    const result = await syncCurrentBalanceCacheForRows(db, ethereumConfig, rows, {
      ...context, scanBudget: context.runBudget,
      runBudget: createBlacklistConfigBudget(context.runBudget, { established: cap === "capture" ? 0 : 1, onboarding: 0 }, true),
      captureLimit: cap === "capture" ? limit : undefined,
    });
    const d = cap === "mid-failover" ? 7 : 6;
    expect(result).toEqual({ ...oneUpdate, updated: limit - (d - 6), deferredToDebt: d });
    expect(fetchEvmTokenBalance).toHaveBeenCalledTimes(limit);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM cache WHERE key GLOB ?").get(`${CURRENT_BALANCE_DEBT_PREFIX}*`)).toEqual({ n: d });
  });

  it("records provider failures with scoped identity without supplying replacement amounts", async () => {
    vi.mocked(fetchEvmTokenBalance).mockResolvedValue(null);

    const result = await syncEthereumRow({
      id: "3b",
      address: "0x333",
      amount_native: 1250,
      amount_usd_at_event: 1250,
      amount_source: "historical_balance",
      amount_status: "resolved",
      tx_hash: "0xblacklist-fail",
      block_number: 3,
      timestamp: 12,
    });

    expect(result).toEqual({ ...oneUpdate, updated: 0, failed: 1 });
    expectWrite({
      address: "0x333",
      configKey: ethereumConfig.configKey,
      contractAddress: ethereumConfig.contractAddress,
      amountNative: null,
      amountUsd: null,
      status: "provider_failed",
      lastErrorClass: "provider_null",
      consecutiveFailures: 1,
    });
  });

  it("updates provider-failure metadata without replacing prior amount columns", async () => {
    const actual = await vi.importActual<typeof import("../../../lib/blacklist-current-balances")>(
      "../../../lib/blacklist-current-balances",
    );
    const { sqlite, db } = fixtures.open();
    const previous = {
      stablecoin: "USDT" as const, chainId: "ethereum", address: "0x333",
      configKey: ethereumConfig.configKey, contractAddress: ethereumConfig.contractAddress,
      amountNative: 1250, amountUsd: 1249, source: "current_balance",
      status: "resolved" as const, observedAt: 100, lastSuccessfulObservedAt: 100,
      attemptCount: 2, lastAttemptedAt: 100, lastErrorClass: null, consecutiveFailures: 0,
    };
    await actual.upsertBlacklistCurrentBalance(db, previous);
    await actual.upsertBlacklistCurrentBalance(db, { ...previous, address: "0x444", amountNative: 99, amountUsd: 98 });

    await actual.upsertBlacklistCurrentBalance(db, {
      ...previous,
      amountNative: null,
      amountUsd: null,
      source: "current_balance",
      status: "provider_failed",
      observedAt: 123,
      lastSuccessfulObservedAt: null,
      attemptCount: 1,
      lastAttemptedAt: 123,
      lastErrorClass: "provider_null",
      consecutiveFailures: 1,
    });

    expect(sqlite.prepare(`SELECT address, amount_native, amount_usd, status, observed_at,
      last_successful_observed_at, attempt_count, last_attempted_at, last_error_class, consecutive_failures
      FROM blacklist_current_balances ORDER BY address`).all()).toEqual([
      { address: "0x333", amount_native: 1250, amount_usd: 1249, status: "provider_failed",
        observed_at: 100, last_successful_observed_at: 100, attempt_count: 3,
        last_attempted_at: 123, last_error_class: "provider_null", consecutive_failures: 1 },
      { address: "0x444", amount_native: 99, amount_usd: 98, status: "resolved",
        observed_at: 100, last_successful_observed_at: 100, attempt_count: 2,
        last_attempted_at: 100, last_error_class: null, consecutive_failures: 0 },
    ]);
  });

  it("does NOT override genuine zero balance with historical amount for non-gold stablecoins", async () => {
    vi.mocked(fetchEvmTokenBalance).mockResolvedValue(0);

    const result = await syncEthereumRow({
      id: "4",
      address: "0x444",
      amount_native: 5000,
      amount_usd_at_event: 5000,
      amount_source: "historical_balance",
      amount_status: "resolved",
      tx_hash: "0xblacklist2",
      block_number: 4,
      timestamp: 13,
      methodology_version: "3.6",
    });

    expect(result).toEqual(oneUpdate);
    expectWrite({
      address: "0x444",
      amountNative: 0, // genuine zero, NOT overridden to 5000
      status: "resolved",
    });
  });

  it.each([[0, 12.5], [7, null]] as const)("values A7A5 with a %i-hour-old price", async (age, amountUsd) => {
    vi.mocked(fetchEvmTokenBalance).mockResolvedValue(1_000);
    if (age) vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = makePriceDb(0.0125, Math.floor(Date.now() / 1000) - age * 3600);
    expect(await syncA7a5Row(db, {
      id: "5", address: "0x555", tx_hash: "0xa7a5",
      block_number: 5, timestamp: 14, methodology_version: "3.8",
    })).toEqual(oneUpdate);
    expectWrite({ stablecoin: "A7A5", address: "0x555", amountNative: 1_000, amountUsd });
  });

  it.each(["PAXG", "XAUT"] as const)("preserves %s successful evidence when the current gold read fails", async (stablecoin) => {
    const actual = await vi.importActual<typeof import("../../../lib/blacklist-current-balances")>("../../../lib/blacklist-current-balances");
    const { sqlite, db } = fixtures.open();
    const config = { ...ethereumConfig, stablecoin };
    await actual.upsertBlacklistCurrentBalance(db, {
      stablecoin, chainId: "ethereum", address: "0xgold", configKey: config.configKey,
      contractAddress: config.contractAddress, amountNative: 12, amountUsd: 24_000,
      source: "current_balance", status: "resolved", observedAt: 100, lastSuccessfulObservedAt: 100,
      attemptCount: 1, lastAttemptedAt: 100, lastErrorClass: null, consecutiveFailures: 0,
    });
    vi.mocked(upsertBlacklistCurrentBalance).mockImplementationOnce(actual.upsertBlacklistCurrentBalance);
    vi.mocked(fetchEvmTokenBalance).mockResolvedValue(null);
    await syncCurrentBalanceCacheForRows(db, config, [makeCacheRow({
      stablecoin, address: "0xgold", amount_native: 50,
    })], { ...makeContext(), assetPriceUsd: 3_000 });
    expect(sqlite.prepare(`SELECT amount_native, amount_usd, status, observed_at, last_successful_observed_at
      FROM blacklist_current_balances`).get()).toEqual({
      amount_native: 12, amount_usd: 24_000, status: "provider_failed", observed_at: 100, last_successful_observed_at: 100,
    });
  });

  it.each([
    ["PAXG", 2, "gold_event_zero_balance"],
    ["GDLR", 0, "current_balance"],
  ] as const)("respects %s balance semantics after an observed zero", async (stablecoin, amountNative, source) => {
    vi.mocked(fetchEvmTokenBalance).mockResolvedValue(0);
    await syncCurrentBalanceCacheForRows(fixtures.open().db, { ...ethereumConfig, stablecoin },
      [makeCacheRow({ stablecoin, amount_native: 2 })], { ...makeContext(), assetPriceUsd: 3_000 });
    expect(upsertBlacklistCurrentBalance).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      amountNative, amountUsd: amountNative * 3_000, source, status: "resolved",
    }));
  });
});
