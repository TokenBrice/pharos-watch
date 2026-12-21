import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";

vi.mock("../../../lib/abort", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/abort")>();
  return {
    ...actual,
    sleepWithSignal: vi.fn(async (_ms: number, signal?: AbortSignal) => {
      actual.throwIfAborted(signal);
    }),
  };
});

import { fetchTronEventsIncremental, parseTronEvent, validateTronPaginationUrl } from "../tron-source";
import { CONTRACT_CONFIGS } from "../../../lib/blacklist-contracts";
import { createBudget, type RateLimitedFetch } from "../../../lib/evm-logs";
import type { ContractEventConfig } from "../../../lib/blacklist-contracts";
import type { BlacklistRunBudget } from "../../../lib/blacklist/run-budget";

function findConfig(stablecoinId: string) {
  const config = CONTRACT_CONFIGS.find((c) => c.stablecoinId === stablecoinId && c.chain.chainId === "tron");
  if (!config) throw new Error(`No Tron config for ${stablecoinId}`);
  return config;
}

const noopLimiter: RateLimitedFetch = (fn) => fn();

function makeRunBudget(subrequestLimit = 100): BlacklistRunBudget {
  return {
    subrequestBudget: createBudget(subrequestLimit),
    deadlineMs: Date.now() + 60_000,
    minimumConfigWindowMs: 0,
  };
}

describe("parseTronEvent", () => {
  it("parses legacy USDT AddedBlackList via _blackListedUser key", () => {
    const config = findConfig("usdt-tether");
    const row = parseTronEvent(config, {
      block_number: 100,
      block_timestamp: 1_700_000_000_000,
      transaction_id: "ab".repeat(32),
      event_index: 0,
      event_name: "AddedBlackList",
      result: { _blackListedUser: "0xaa".padEnd(42, "a") },
    });
    expect(row).not.toBeNull();
    expect(row!.event_type).toBe("blacklist");
    expect(row!.address).toBe("0xaa".padEnd(42, "a"));
    expect(row!.amount_status).toBe("recoverable_pending");
    expect(row!.amount_last_error_class).toBeNull();
  });

  it("marks amountless Tron unblacklist events permanently unavailable with an explicit reason", () => {
    const usdtRow = parseTronEvent(findConfig("usdt-tether"), {
      block_number: 150,
      block_timestamp: 1_700_000_050_000,
      transaction_id: "bc".repeat(32),
      event_index: 0,
      event_name: "RemovedBlackList",
      result: { _user: "0xaa".padEnd(42, "a") },
    });
    expect(usdtRow).toMatchObject({
      event_type: "unblacklist",
      amount_native: null,
      amount_source: "unavailable",
      amount_status: "permanently_unavailable",
      amount_last_error_class: "tron_release_amount_not_tracked",
    });

    const usd1Row = parseTronEvent(findConfig("usd1-world-liberty-financial"), {
      block_number: 151,
      block_timestamp: 1_700_000_060_000,
      transaction_id: "bd".repeat(32),
      event_index: 0,
      event_name: "Unfreeze",
      result: { caller: "0x11".padEnd(42, "1"), account: "0x22".padEnd(42, "2") },
    });
    expect(usd1Row).toMatchObject({
      event_type: "unblacklist",
      amount_native: null,
      amount_source: "unavailable",
      amount_status: "permanently_unavailable",
      amount_last_error_class: "tron_release_amount_not_tracked",
    });
  });

  it("parses legacy USDT DestroyedBlackFunds with amount from _balance", () => {
    const config = findConfig("usdt-tether");
    const row = parseTronEvent(config, {
      block_number: 200,
      block_timestamp: 1_700_000_100_000,
      transaction_id: "cd".repeat(32),
      event_index: 1,
      event_name: "DestroyedBlackFunds",
      result: { _blackListedUser: "0xbb".padEnd(42, "b"), _balance: "12345000000" },
    });
    expect(row).not.toBeNull();
    expect(row!.event_type).toBe("destroy");
    expect(row!.amount_native).toBe(12345);
    expect(() => parseTronEvent(config, { block_number: 200, block_timestamp: 1_700_000_100_000,
      transaction_id: "cd".repeat(32), event_index: 1, event_name: "DestroyedBlackFunds",
      result: { _blackListedUser: "0xbb".padEnd(42, "b") } })).toThrow("invalid-event-amount");
    expect(row!.amount_status).toBe("resolved");
  });

  it("parses USD1 Freeze via tronResultKey=account", () => {
    const config = findConfig("usd1-world-liberty-financial");
    const row = parseTronEvent(config, {
      block_number: 300,
      block_timestamp: 1_700_000_200_000,
      transaction_id: "ef".repeat(32),
      event_index: 0,
      event_name: "Freeze",
      result: { caller: "0x11".padEnd(42, "1"), account: "0x22".padEnd(42, "2") },
    });
    expect(row).not.toBeNull();
    expect(row!.event_type).toBe("blacklist");
    expect(row!.address).toBe("0x22".padEnd(42, "2"));
  });

  it("returns null on unknown event name", () => {
    const config = findConfig("usdt-tether");
    const row = parseTronEvent(config, {
      block_number: 400,
      block_timestamp: 1_700_000_300_000,
      transaction_id: "tx_noop",
      event_index: 0,
      event_name: "Transfer",
      result: {},
    });
    expect(row).toBeNull();
  });

  it("rejects a recognized event without required address evidence", () => {
    const config = findConfig("usdt-tether");
    expect(() => parseTronEvent(config, {
      block_number: 401,
      block_timestamp: 1_700_000_300_000,
      transaction_id: "ab".repeat(32),
      event_index: 1,
      event_name: "AddedBlackList",
      result: {},
    })).toThrow("invalid-address");
  });

  it("falls back to positional slot 0 when no named key matches", () => {
    const config = findConfig("usdt-tether");
    const row = parseTronEvent(config, {
      block_number: 500,
      block_timestamp: 1_700_000_400_000,
      transaction_id: "12".repeat(32),
      event_index: 0,
      event_name: "AddedBlackList",
      result: { "0": "0x33".padEnd(42, "3") },
    });
    expect(row).not.toBeNull();
    expect(row!.address).toBe("0x33".padEnd(42, "3"));
  });
});

describe("TronGrid pagination validation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts only the same HTTPS endpoint, contract, and event", () => {
    const config = findConfig("usdt-tether");
    const eventName = "AddedBlackList";
    const valid = `https://api.trongrid.io/v1/contracts/${config.contractAddress}/events?event_name=${eventName}&fingerprint=abc`;

    expect(validateTronPaginationUrl(valid, config.contractAddress, eventName)).toBe(valid);
    expect(
      validateTronPaginationUrl(
        `https://example.com/v1/contracts/${config.contractAddress}/events?event_name=${eventName}`,
        config.contractAddress,
        eventName,
      ),
    ).toBeNull();
    expect(
      validateTronPaginationUrl(
        `https://api.trongrid.io/v1/contracts/${config.contractAddress}/events?event_name=RemovedBlackList`,
        config.contractAddress,
        eventName,
      ),
    ).toBeNull();
  });

  it("rejects a cyclic next link without issuing another request", async () => {
    const baseConfig = findConfig("usdt-tether");
    const firstEvent = baseConfig.events[0]!;
    const config: ContractEventConfig = { ...baseConfig, events: [firstEvent] };
    const eventName = firstEvent.signature.split("(")[0];
    const next = `https://api.trongrid.io/v1/contracts/${config.contractAddress}/events?event_name=${eventName}&fingerprint=repeat`;
    const fetchMock = mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      outcomes: [
        { body: { success: true, data: [], meta: { links: { next } } }, status: 200 },
        { body: { success: true, data: [], meta: { links: { next } } }, status: 200 },
      ],
    }], { requireMatch: true });

    const result = await fetchTronEventsIncremental(config, "secret", 0, makeRunBudget(), noopLimiter);

    expect(result).toMatchObject({ apiError: true, incomplete: true, providerCalls: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("fetchTronEventsIncremental cursor safety", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([true, false])("holds pages with mismatched names or missing continuation (saturated=%s)", async (saturated) => {
    const base = findConfig("usdt-tether");
    const eventDef = base.events.find((event) => event.signature.startsWith("AddedBlackList"))!;
    const config = { ...base, events: [eventDef] };
    const data = Array.from({ length: saturated ? 200 : 1 }, (_, index) => ({
      block_number: 100 + index, block_timestamp: 1_700_000_000_000 + index,
      transaction_id: index.toString(16).padStart(64, "0"), event_index: 0,
      event_name: saturated ? "AddedBlackList" : "RemovedBlackList", result: { _blackListedUser: "0xaa".padEnd(42, "a") },
    }));
    const fetchMock = mockFetch([{ match: "api.trongrid.io/v1/contracts/",
      body: { success: true, data }, status: 200 }], { requireMatch: true });
    const result = await fetchTronEventsIncremental(config, "key", 1_699_999_000_000, makeRunBudget(), noopLimiter);
    expect(result).toMatchObject({ incomplete: true, apiError: true, coveredTopicCount: 0, scannedToTimestamp: null });
    expect(result.rows).toHaveLength(saturated ? 200 : 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([null, "[]", "42"])("holds malformed address evidence with prior %s then consumes only after durable third-scan quarantine", async (priorValue) => {
    const base = findConfig("usdt-tether");
    const config = { ...base, events: [base.events.find((event) => event.signature.startsWith("AddedBlackList"))!] };
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)");
    const db = { prepare(sql: string) {
      let args: (string | number)[] = [];
      return { bind(...values: (string | number)[]) { args = values; return this; },
        async first() { return sqlite.prepare(sql).get(...args) ?? null; },
        async run() { return sqlite.prepare(sql).run(...args); } };
    } } as unknown as D1Database;
    const timestamp = 1_700_000_000_000;
    const valid = { block_number: 100, block_timestamp: timestamp, transaction_id: "ab".repeat(32),
      event_index: 0, event_name: "AddedBlackList", result: { _blackListedUser: "0x" + "11".repeat(20) } };
    if (priorValue != null) {
      sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(
        `blacklist:decode-retry:${config.configKey}:${valid.block_number}:${valid.transaction_id}:1`, priorValue, 0,
      );
    }
    mockFetch([{ match: "api.trongrid.io/v1/contracts/", body: { success: true, data: [
      valid, { ...valid, block_timestamp: timestamp + 1000, event_index: 1, result: {} },
      { ...valid, block_timestamp: timestamp + 2000, event_index: 2 },
    ], meta: {} } }], { requireMatch: true });
    const deadline = Date.now() + 600_000;
    for (let scan = 1; scan <= 3; scan++) {
      const result = await fetchTronEventsIncremental(config, null, 0,
        { ...makeRunBudget(), deadlineMs: deadline + scan }, noopLimiter, undefined, db);
      expect(result.rows.map((row) => row.timestamp)).toEqual(scan < 3 ? [timestamp / 1000] : [timestamp / 1000, timestamp / 1000 + 2]);
      if (scan < 3) expect(result.scannedToTimestamp).toBe(timestamp + 999);
      else expect(result.scannedToTimestamp).toBeGreaterThan(timestamp + 2000);
      expect(result.incomplete).toBe(scan < 3);
    }
    const state = JSON.parse(String(sqlite.prepare("SELECT value FROM cache").get()!.value));
    expect(state).toMatchObject({ quarantined: true, attempts: 3, reason: "invalid-address" });
    sqlite.close();
  });

  it("uses confirmed, safe-head-bounded timestamp filters", async () => {
    const baseConfig = findConfig("usdt-tether");
    const config: ContractEventConfig = { ...baseConfig, events: [baseConfig.events[0]!] };
    const lastTimestampMs = Date.now() - 86_400_000;
    const fetchMock = mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      body: { success: true, data: [], meta: {} },
    }], { requireMatch: true });

    await fetchTronEventsIncremental(config, null, lastTimestampMs, makeRunBudget(), noopLimiter);

    const requested = new URL(fetchMock.getHistory()[0]!.url);
    expect(requested.searchParams.get("min_block_timestamp")).toBe(String(lastTimestampMs));
    expect(Number(requested.searchParams.get("max_block_timestamp"))).toBeLessThanOrEqual(Date.now() - 15 * 60_000);
    expect(requested.searchParams.get("only_confirmed")).toBe("true");
  });

  it("marks the scan incomplete when a later event family fails", async () => {
    const config = findConfig("usdt-tether");
    mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      outcomes: [
        {
          body: {
            success: true,
            data: [{
              block_number: 100,
              block_timestamp: 1_700_000_000_000,
              transaction_id: "34".repeat(32),
              event_index: 0,
              event_name: "AddedBlackList",
              result: { _blackListedUser: "0xaa".padEnd(42, "a") },
            }],
            meta: {},
          },
        },
        { body: "server error", status: 500 },
      ],
    }], { requireMatch: true });

    const result = await fetchTronEventsIncremental(config, null, 0, makeRunBudget(), noopLimiter);

    expect(result.rows).toHaveLength(1);
    expect(result.maxBlock).toBe(1_700_000_000_000);
    expect(result.apiError).toBe(true);
    expect(result.incomplete).toBe(true);
  });

  it("treats a local deadline admission denial as incomplete, not a provider error", async () => {
    const baseConfig = findConfig("usdt-tether");
    const config: ContractEventConfig = { ...baseConfig, events: [baseConfig.events[0]!] };
    const fetchMock = mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      body: { success: true, data: [], meta: {} },
    }], { requireMatch: true });
    const budget = makeRunBudget();
    const deadlineLimiter: RateLimitedFetch = (fn) => {
      budget.deadlineMs = Date.now() - 1;
      return fn();
    };

    const result = await fetchTronEventsIncremental(config, null, 0, budget, deadlineLimiter);

    expect(result).toMatchObject({
      apiError: false,
      incomplete: true,
      scannedToTimestamp: null,
      coveredTopicCount: 0,
      providerCalls: 0,
      localBudgetStop: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not blame TronGrid when a healthy page arrives after the scan deadline", async () => {
    const baseConfig = findConfig("usdt-tether");
    const config: ContractEventConfig = { ...baseConfig, events: [baseConfig.events[0]!] };
    const realNow = Date.now.bind(Date);
    let advanced = false;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + (advanced ? 120_000 : 0));
    const fetchMock = mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      respond: () => {
        advanced = true;
        return { body: { success: true, data: [], meta: {} }, status: 200 };
      },
    }], { requireMatch: true });

    try {
      const result = await fetchTronEventsIncremental(config, null, 0, makeRunBudget(), noopLimiter);
      expect(result).toMatchObject({
        apiError: false,
        incomplete: true,
        scannedToTimestamp: null,
        providerCalls: 1,
        localBudgetStop: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("fails closed when the cursor is ahead of the clock-derived safe head", async () => {
    const baseConfig = findConfig("usdt-tether");
    const config: ContractEventConfig = { ...baseConfig, events: [baseConfig.events[0]!] };
    const fetchMock = mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      body: { success: true, data: [], meta: {} },
    }], { requireMatch: true });

    const result = await fetchTronEventsIncremental(
      config, null, Date.now() - 60_000, makeRunBudget(), noopLimiter,
    );

    expect(result).toMatchObject({
      apiError: true,
      incomplete: true,
      scannedToTimestamp: null,
      coveredTopicCount: 0,
      providerCalls: 0,
      coverageOutcome: "cursor_ahead",
      failureSamples: ["cursor-ahead"],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("marks the scan incomplete when pagination is truncated by the subrequest budget", async () => {
    const baseConfig = findConfig("usdt-tether");
    const firstEvent = baseConfig.events[0];
    expect(firstEvent).toBeDefined();
    if (!firstEvent) return;
    const config: ContractEventConfig = {
      ...baseConfig,
      events: [firstEvent],
    };
    const fetchMock = mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      body: {
        success: true,
        data: [],
        meta: {
          links: {
            next: `https://api.trongrid.io/v1/contracts/${config.contractAddress}/events?event_name=${firstEvent.signature.split("(")[0]}&fingerprint=page-2`,
          },
        },
      },
    }], { requireMatch: true });

    const result = await fetchTronEventsIncremental(config, null, 0, makeRunBudget(1), noopLimiter);

    expect(result.rows).toHaveLength(0);
    expect(result.apiError).toBe(false);
    expect(result.incomplete).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

const errorConfigStub = {
  configKey: "tron-test",
  chain: { chainId: "tron", chainName: "Tron", evmChainId: null, explorerUrl: "https://tronscan.org", type: "tron" as const },
  stablecoinId: "usdt-tether",
  stablecoin: "USDT" as const,
  contractAddress: "TRX...",
  decimals: 6,
  events: [
    { signature: "AddedBlackList(address)", topicHash: "0x0", eventType: "blacklist" as const, hasAmount: false },
  ],
};

describe("fetchTronEventsIncremental error propagation", () => {
  it("returns apiError=true when TronGrid responds with HTTP 500", async () => {
    mockFetch([{ match: "api.trongrid.io", body: "server error", status: 500 }]);
    const result = await fetchTronEventsIncremental(
      errorConfigStub,
      null,
      0,
      makeRunBudget(),
      noopLimiter,
      undefined,
    );
    expect(result.apiError).toBe(true);
    expect(result.rows).toHaveLength(0);
  });

  it("meters each physical retry and refuses a retry beyond the shared cap", async () => {
    const fetcher = mockFetch([{ match: "api.trongrid.io", body: "server error", status: 503 }]);
    const budget = makeRunBudget(2);
    const result = await fetchTronEventsIncremental(errorConfigStub, null, 0, budget, noopLimiter);
    expect(fetcher.getHistory()).toHaveLength(2);
    expect(budget.subrequestBudget.count).toBe(2);
    expect(result.providerCalls).toBe(2);
    expect(result).toMatchObject({ apiError: true, incomplete: true, scannedToTimestamp: null });
  });

  it("returns apiError=true when TronGrid returns success=false", async () => {
    mockFetch([{ match: "api.trongrid.io", body: { success: false, data: [] }, status: 200 }]);
    const result = await fetchTronEventsIncremental(
      errorConfigStub,
      null,
      0,
      makeRunBudget(),
      noopLimiter,
      undefined,
    );
    expect(result.apiError).toBe(true);
  });

  it("returns apiError=true when TronGrid payload fails Zod validation", async () => {
    mockFetch([{ match: "api.trongrid.io", body: { data: "oops" }, status: 200 }]);
    const result = await fetchTronEventsIncremental(
      errorConfigStub,
      null,
      0,
      makeRunBudget(),
      noopLimiter,
      undefined,
    );
    expect(result.apiError).toBe(true);
    expect(result.rows).toHaveLength(0);
  });

  it("returns apiError=false on success", async () => {
    mockFetch([{ match: "api.trongrid.io", body: { success: true, data: [] }, status: 200 }]);
    const result = await fetchTronEventsIncremental(
      errorConfigStub,
      null,
      0,
      makeRunBudget(),
      noopLimiter,
      undefined,
    );
    expect(result.apiError).toBe(false);
  });
});
