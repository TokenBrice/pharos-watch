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

const tronEvent = (id: string, overrides: Record<string, unknown> = {}) => ({
  block_number: 100, block_timestamp: 1_700_000_000_000, transaction_id: id.repeat(32),
  event_index: 0, event_name: "AddedBlackList", result: { _blackListedUser: "0xaa".padEnd(42, "a") }, ...overrides,
});

describe("parseTronEvent", () => {
  it("parses legacy USDT freeze, release, destroy, positional fallback, and USD1 Freeze/Unfreeze", () => {
    const usdt = findConfig("usdt-tether"), usd1 = findConfig("usd1-world-liberty-financial");
    expect(parseTronEvent(usdt, tronEvent("ab"))).toMatchObject({ event_type: "blacklist", address: "0xaa".padEnd(42, "a"), amount_status: "recoverable_pending", amount_last_error_class: null });
    for (const [cfg, evt] of [
      [usdt, tronEvent("bc", { event_name: "RemovedBlackList", result: { _user: "0xaa".padEnd(42, "a") } })],
      [usd1, tronEvent("bd", { event_name: "Unfreeze", result: { caller: "0x11".padEnd(42, "1"), account: "0x22".padEnd(42, "2") } })],
    ] as const) {
      expect(parseTronEvent(cfg, evt)).toMatchObject({ event_type: "unblacklist", amount_native: null, amount_source: "unavailable", amount_status: "permanently_unavailable", amount_last_error_class: "tron_release_amount_not_tracked" });
    }
    expect(parseTronEvent(usdt, tronEvent("cd", { event_index: 1, event_name: "DestroyedBlackFunds", result: { _blackListedUser: "0xbb".padEnd(42, "b"), _balance: "12345000000" } })))
      .toMatchObject({ event_type: "destroy", amount_native: 12345, amount_status: "resolved" });
    expect(() => parseTronEvent(usdt, tronEvent("cd", { event_index: 1, event_name: "DestroyedBlackFunds", result: { _blackListedUser: "0xbb".padEnd(42, "b") } }))).toThrow("invalid-event-amount");
    expect(parseTronEvent(usd1, tronEvent("ef", { event_name: "Freeze", result: { caller: "0x11".padEnd(42, "1"), account: "0x22".padEnd(42, "2") } }))).toMatchObject({ event_type: "blacklist", address: "0x22".padEnd(42, "2") });
    expect(parseTronEvent(usdt, tronEvent("12", { result: { "0": "0x33".padEnd(42, "3") } }))?.address).toBe("0x33".padEnd(42, "3"));
    expect(parseTronEvent(usdt, tronEvent("12", { event_name: "Transfer", result: {} }))).toBeNull();
    expect(() => parseTronEvent(usdt, tronEvent("ab", { result: {} }))).toThrow("invalid-address");
  });

  it("resolves bool-direction, addressDataIndex, and amountDataIndex Tron events and fails closed", () => {
    const base = findConfig("usdt-tether"), addr = "0x44".padEnd(42, "4");
    const bCfg: ContractEventConfig = { ...base, events: [{ signature: "Blacklisted(address,bool)", topicHash: "0x11".padEnd(66, "1"), eventType: "blacklist", hasAmount: false, eventTypeFromDataBoolIndex: 0 }] };
    const evt = (v: string | boolean | undefined) => tronEvent("34", { event_name: "Blacklisted", result: { "0": addr, "1": v } });
    expect(["true", "false", false, "1", "0"].map((v) => parseTronEvent(bCfg, evt(v))?.event_type)).toEqual(["blacklist", "unblacklist", "unblacklist", "blacklist", "unblacklist"]);
    for (const bad of ["maybe", undefined]) expect(() => parseTronEvent(bCfg, evt(bad))).toThrow("invalid-direction-bool");
    const dCfg: ContractEventConfig = { ...base, events: [{ signature: "DestroyedCustom(address,uint256,string)", topicHash: "0x22".padEnd(66, "2"), eventType: "destroy", hasAmount: true, addressDataIndex: 0, amountDataIndex: 1 }] };
    expect(parseTronEvent(dCfg, tronEvent("56", { event_name: "DestroyedCustom", result: { "0": addr, "1": "7000000", "2": "note" } }))).toMatchObject({ event_type: "destroy", address: addr, amount_native: 7 });
  });
});

describe("TronGrid pagination validation", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("accepts only the same HTTPS endpoint, contract, and event", () => {
    const { contractAddress } = findConfig("usdt-tether"), eventName = "AddedBlackList";
    const valid = `https://api.trongrid.io/v1/contracts/${contractAddress}/events?event_name=${eventName}&fingerprint=abc`;
    expect([
      validateTronPaginationUrl(valid, contractAddress, eventName),
      validateTronPaginationUrl(`https://example.com/v1/contracts/${contractAddress}/events?event_name=${eventName}`, contractAddress, eventName),
      validateTronPaginationUrl(`https://api.trongrid.io/v1/contracts/${contractAddress}/events?event_name=RemovedBlackList`, contractAddress, eventName),
    ]).toEqual([valid, null, null]);
  });

  it("rejects a cyclic next link without issuing another request", async () => {
    const base = findConfig("usdt-tether"), firstEvent = base.events[0]!;
    const config: ContractEventConfig = { ...base, events: [firstEvent] };
    const next = `https://api.trongrid.io/v1/contracts/${config.contractAddress}/events?event_name=${firstEvent.signature.split("(")[0]}&fingerprint=repeat`;
    const fetchMock = mockFetch([{ match: "api.trongrid.io/v1/contracts/", outcomes: [
      { body: { success: true, data: [], meta: { links: { next } } }, status: 200 },
      { body: { success: true, data: [], meta: { links: { next } } }, status: 200 },
    ] }], { requireMatch: true });
    expect(await fetchTronEventsIncremental(config, "secret", 0, makeRunBudget(), noopLimiter)).toMatchObject({ apiError: true, incomplete: true, providerCalls: 2 });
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

  it("re-reads the previous day of the event index under confirmed, safe-head-bounded filters", async () => {
    const baseConfig = findConfig("usdt-tether");
    const config: ContractEventConfig = { ...baseConfig, events: [baseConfig.events[0]!] };
    const lastTimestampMs = Date.now() - 86_400_000;
    const fetchMock = mockFetch([{
      match: "api.trongrid.io/v1/contracts/",
      body: { success: true, data: [], meta: {} },
    }], { requireMatch: true });

    const result = await fetchTronEventsIncremental(config, null, lastTimestampMs, makeRunBudget(), noopLimiter);
    expect(result.apiError).toBe(false);

    const requested = new URL(fetchMock.getHistory()[0]!.url);
    expect(requested.searchParams.get("min_block_timestamp")).toBe(String(lastTimestampMs - 86_400_000));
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
            data: [tronEvent("34")],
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
  it("meters each physical retry and refuses a retry beyond the shared cap", async () => {
    const fetcher = mockFetch([{ match: "api.trongrid.io", body: "server error", status: 503 }]);
    const budget = makeRunBudget(2);
    const result = await fetchTronEventsIncremental(errorConfigStub, null, 0, budget, noopLimiter);
    expect(fetcher.getHistory()).toHaveLength(2);
    expect(budget.subrequestBudget.count).toBe(2);
    expect(result.providerCalls).toBe(2);
    expect(result).toMatchObject({ apiError: true, incomplete: true, scannedToTimestamp: null });
  });

  it.each([{ success: false, data: [] }, { data: "oops" }])("returns apiError=true for a TronGrid 200 body %j", async (body) => {
    mockFetch([{ match: "api.trongrid.io", body, status: 200 }]);
    const result = await fetchTronEventsIncremental(errorConfigStub, null, 0, makeRunBudget(), noopLimiter);
    expect(result).toMatchObject({ apiError: true, rows: [] });
  });
});
