import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  decodeAddress,
  decodeUint256,
  decodeUint256Word,
  createBudget,
  budgetExhausted,
  createRateLimiter,
  getEvmBlockNumber,
  fetchEvmLogsForTopicWithCompleteness,
  readDataWord,
} from "../evm-logs";
import {
  encodeAddress,
  encodeAddressCallData,
  encodeBalanceOfCallData,
  encodeUint256,
  normalizeEvmAddress,
} from "../evm-selectors";

describe("decodeAddress", () => {

  it("returns lowercase address", () => {
    const topic = "0x000000000000000000000000DAC17F958D2EE523A2206206994597C13D831EC7";
    expect(decodeAddress(topic)).toBe("0xdac17f958d2ee523a2206206994597c13d831ec7");
  });

  it("handles zero address (mint from)", () => {
    const topic = "0x0000000000000000000000000000000000000000000000000000000000000000";
    expect(decodeAddress(topic)).toBe("0x0000000000000000000000000000000000000000");
  });
});


describe("readDataWord", () => {
  const USER = "000000000000000000000000aaaa1111aaaa2222aaaa3333aaaa4444aaaa5555";
  const TOKEN = "000000000000000000000000bbbb1111bbbb2222bbbb3333bbbb4444bbbb5555";
  const AMOUNT = "0000000000000000000000000000000000000000000000000de0b6b3a7640000";

  it("returns slot-1 when composed correctly", () => {
    expect(readDataWord("0x" + USER + TOKEN + AMOUNT, 1)).toBe("0x" + TOKEN);
  });
  it("returns null when slot is out of range", () => {
    expect(readDataWord("0x" + USER, 3)).toBeNull();
  });
  it("handles data without 0x prefix", () => {
    expect(readDataWord(USER, 0)).toBe("0x" + USER);
  });
  it("composes with decodeAddress for unindexed-param extraction", () => {
    expect(decodeAddress(readDataWord("0x" + USER + TOKEN, 0)!)).toBe(
      "0xaaaa1111aaaa2222aaaa3333aaaa4444aaaa5555",
    );
  });
});


describe("decodeUint256", () => {
  it("decodes standard uint256 with 18 decimals", () => {
    const hex = "0x" + "de0b6b3a7640000".padStart(64, "0");
    expect(decodeUint256(hex, 18)).toBeCloseTo(1.0, 10);
  });

  it("decodes uint256 with 6 decimals (USDC)", () => {
    const hex = "0x" + "f4240".padStart(64, "0");
    expect(decodeUint256(hex, 6)).toBeCloseTo(1.0, 10);
  });

  it("decodes zero value", () => {
    const hex = "0x" + "0".padStart(64, "0");
    expect(decodeUint256(hex, 18)).toBe(0);
  });

  it("handles hex without 0x prefix", () => {
    const hex = "00000000000000000000000000000000000000000000000000000000000f4240";
    expect(decodeUint256(hex, 6)).toBeCloseTo(1.0, 10);
  });

  it("decodes large values (1 billion USDC)", () => {
    const hex = "0x" + "38d7ea4c68000".padStart(64, "0");
    expect(decodeUint256(hex, 6)).toBeCloseTo(1_000_000_000, 0);
  });
});

describe("decodeUint256Word", () => {
  it("returns null for malformed or short words", () => {
    expect(decodeUint256Word(null, 6)).toBeNull();
    expect(decodeUint256Word("0xf4240", 6)).toBeNull();
    expect(decodeUint256Word("0x" + "g".repeat(64), 6)).toBeNull();
  });

  it("decodes a strict 32-byte word", () => {
    const word = "0x" + "f4240".padStart(64, "0");
    expect(decodeUint256Word(word, 6)).toBe(1);
  });
});


describe("budgetExhausted", () => {
  it("returns false when under limit", () => {
    expect(budgetExhausted({ count: 5, limit: 10 })).toBe(false);
  });

  it("returns true when at limit", () => {
    expect(budgetExhausted({ count: 10, limit: 10 })).toBe(true);
  });

});


describe("createRateLimiter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });


  it("enforces timing between sequential calls", async () => {
    const limiter = createRateLimiter(5);
    const callTimes: number[] = [];

    const p1 = limiter(async () => {
      callTimes.push(Date.now());
      return 1;
    });

    const p2 = limiter(async () => {
      callTimes.push(Date.now());
      return 2;
    });

    await vi.advanceTimersByTimeAsync(500);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(1);
    expect(r2).toBe(2);
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1] - callTimes[0]).toBeGreaterThanOrEqual(200);
  });
});


describe("getEvmBlockNumber", () => {
  beforeEach(() => {
    mockFetch([], { requireMatch: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const noopLimiter = <T>(fn: () => Promise<T>) => fn();

  it.each(["0x", "0x20000000000001"])("rejects malformed or unsafe head %s", async (result) => {
    mockFetch([{ match: () => true, body: { result } }]);

    const budget = createBudget(10);
    await expect(getEvmBlockNumber(1, null, noopLimiter, budget)).resolves.toBeNull();
    expect(budget.count).toBe(1);
  });

  it("parses valid hex block numbers", async () => {
    mockFetch([{ match: () => true, body: { result: "0x1312d00" } }]);

    await expect(getEvmBlockNumber(1, null, noopLimiter, createBudget(10))).resolves.toBe(20_000_000);
  });
});


describe("fetchEvmLogsForTopicWithCompleteness", () => {
  beforeEach(() => {
    mockFetch([], { requireMatch: true });
    vi.spyOn(console, "warn");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const noopLimiter = <T>(fn: () => Promise<T>) => fn();

  it.each([null, { topics: ["not-a-topic"] }, { logIndex: "0xzz" }, { logIndex: "" }])(
    "normalizes zero and fences malformed peers: %j", async (defect) => {
      const valid = { ...logAt(1), transactionIndex: "0x" };
      const rejectedLogs = defect ? [{ ...valid, ...defect }] : [];
      mockFetch([{ match: () => true, body: {
        status: "1", message: "OK", result: [{ ...valid, logIndex: "0x" }, ...rejectedLogs],
      } }]);
      const result = await fetchEvmLogsForTopicWithCompleteness(
        1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, createBudget(10),
      );
      expect(result).toMatchObject({ complete: !defect, logs: [valid], scannedToBlock: defect ? 0 : 100 });
      expect(result.rejectedLogs ?? []).toEqual(rejectedLogs);
      if (defect) expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("etherscan_logs_malformed_entries_dropped"));
      if (defect) expect(result).toMatchObject({ validatedToBlock: 100, failureReason: "etherscan-malformed-logs" });
    },
  );

  it("marks the scan incomplete on HTTP error", async () => {
    vi.useFakeTimers();
    mockFetch([{ match: () => true, body: "Server Error", status: 500 }]);

    const budget = createBudget(10);
    const pending = fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, budget);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.complete).toBe(false);
    expect(result.logs).toEqual([]);
  });

  it("returns a complete empty result on 'No records found'", async () => {
    mockFetch([{ match: () => true, body: { status: "0", message: "No records found", result: [] } }]);

    const budget = createBudget(10);
    const result = await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, budget);

    expect(result).toMatchObject({ complete: true, logs: [], scannedToBlock: 100 });
  });

  it("rejects a 'No records found' body whose result is an error string", async () => {
    mockFetch([{ match: () => true, body: { status: "0", message: "No records found", result: "rate limit exceeded" } }]);

    const budget = createBudget(10);
    const result = await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, budget);

    expect(result).toMatchObject({ complete: false, logs: [], scannedToBlock: -1 });
    expect(result.failureReason).toEqual(expect.any(String));
  });

  it("marks the scan incomplete when budget is exhausted", async () => {
    const budget = { count: 10, limit: 10 };
    const result = await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, budget);

    expect(result).toMatchObject({
      complete: false,
      logs: [],
      scannedToBlock: -1,
      failureReason: "budget-exhausted",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("marks the scan incomplete at max recursion depth", async () => {
    const budget = createBudget(10);
    const result = await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 9, noopLimiter, budget);

    expect(result).toMatchObject({
      complete: false,
      logs: [],
      scannedToBlock: -1,
      failureReason: "max-recursion-depth",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  function logAt(block: number, index = 0) {
    return {
      address: "0x" + "11".repeat(20),
      topics: ["0x" + "22".repeat(32)],
      data: "0x",
      blockNumber: `0x${block.toString(16)}`,
      timeStamp: "0x1000",
      transactionHash: `0x${(block * 1000 + index).toString(16).padStart(64, "0")}`,
      logIndex: `0x${index.toString(16)}`,
    };
  }

  it("splits a capped adjacent-block range into two complete singleton scans", async () => {
    const first = Array.from({ length: 600 }, (_, index) => logAt(100, index));
    const second = Array.from({ length: 600 }, (_, index) => logAt(101, index));
    mockFetch([
      range(100, 101, [...first, ...second].slice(0, 1000)),
      range(100, 100, first),
      range(101, 101, second),
    ]);
    const result = await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 100, 101, 0, noopLimiter, createBudget(10));
    expect(result).toMatchObject({ complete: true, scannedToBlock: 101, calls: 3 });
    expect(result.logs).toEqual([...first, ...second]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  const cappedLogs = Array.from({ length: 1000 }, (_, index) => logAt(0, index));
  function range(from: number, to: number, result: typeof cappedLogs, message = "OK") {
    return {
      match: (request: Request) => {
        const params = new URL(request.url).searchParams;
        return params.get("fromBlock") === String(from) && params.get("toBlock") === String(to);
      },
      body: { status: message === "OK" ? "1" : "0", message, result },
    };
  }


  it("recursively splits into disjoint contiguous ranges", async () => {
    const first = [logAt(1), logAt(50)];
    const second = [logAt(51), logAt(100)];
    const fetchSpy = mockFetch([
      range(0, 100, cappedLogs),
      range(0, 50, first),
      range(51, 100, second),
    ], { requireMatch: true });
    const budget = createBudget(10);
    const result = await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, budget);
    expect(result).toEqual({
      logs: [...first, ...second], complete: true, scannedToBlock: 100,
      calls: 3, maxDepth: 1, failureReason: undefined,
      rejectedLogs: [], validatedToBlock: undefined,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(budget.count).toBe(3);
  });

  it("does not advance past a capped unsplittable block", async () => {
    mockFetch([range(0, 0, cappedLogs)], { requireMatch: true });
    const result = await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 0, 0, noopLimiter, createBudget(10));
    expect(result).toEqual({
      logs: cappedLogs, complete: false, scannedToBlock: -1, calls: 1,
      maxDepth: 0, failureReason: "etherscan-result-cap-unsplittable",
    });
  });

  it("propagates nested first-child failure without requesting later ranges", async () => {
    const fetchSpy = mockFetch([
      range(0, 100, cappedLogs),
      range(0, 50, cappedLogs),
      range(0, 25, [], "NOTOK"),
    ], { requireMatch: true });
    const budget = createBudget(10);
    expect(await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, budget)).toEqual({
      logs: [], complete: false, scannedToBlock: -1, calls: 3, maxDepth: 2, failureReason: "NOTOK",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(budget.count).toBe(3);
  });

  it("retains the first child's logs and contiguous watermark when the second exhausts its budget", async () => {
    const first = [logAt(50)];
    const fetchSpy = mockFetch([range(0, 100, cappedLogs), range(0, 50, first)], { requireMatch: true });
    const budget = createBudget(2);
    expect(await fetchEvmLogsForTopicWithCompleteness(1, "0x123", "0xabc", null, 0, 100, 0, noopLimiter, budget)).toEqual({
      logs: first, complete: false, scannedToBlock: 50, calls: 2, maxDepth: 1, failureReason: "budget-exhausted",
      rejectedLogs: [], validatedToBlock: undefined,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(budget.count).toBe(2);
  });

  it("converts a local explorer timeout to incomplete coverage while rethrowing parent aborts", async () => {
    const hang = vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_, rej) => {
      init?.signal?.addEventListener("abort", () => rej(init.signal?.reason), { once: true });
    }));
    vi.stubGlobal("fetch", hang);
    const parent = new AbortController();
    const timedOut = await fetchEvmLogsForTopicWithCompleteness(137, "0x123", "0xabc", null, 10, 20, 0, noopLimiter, createBudget(5), parent.signal, 15);
    expect(timedOut).toEqual({ logs: [], complete: false, scannedToBlock: 9, calls: 1, maxDepth: 0, failureReason: "etherscan-timeout" });
    parent.abort(new Error("parent-stop"));
    await expect(fetchEvmLogsForTopicWithCompleteness(137, "0x123", "0xabc", null, 10, 20, 0, noopLimiter, createBudget(5), parent.signal, 1000)).rejects.toThrow("parent-stop");
  });
});

describe("evm selector ABI encoders", () => {

  it("rejects non-20-byte or non-hex addresses", () => {
    expect(() => encodeAddress("0x1111")).toThrow(/expected 20-byte hex address/);
    expect(() => encodeAddress("0xzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")).toThrow(
      /expected 20-byte hex address/,
    );
  });

  it("encodes uint256 words and rejects invalid values", () => {
    expect(encodeUint256(42n)).toBe("000000000000000000000000000000000000000000000000000000000000002a");
    expect(encodeUint256(0)).toBe("0000000000000000000000000000000000000000000000000000000000000000");
    expect(() => encodeUint256(-1n)).toThrow(/value out of range/);
    expect(() => encodeUint256(Number.MAX_SAFE_INTEGER + 1)).toThrow(/non-negative safe integer/);
    expect(() => encodeUint256(1n << 256n)).toThrow(/value out of range/);
  });

  it("builds balanceOf calldata through the canonical address encoder", () => {
    expect(encodeBalanceOfCallData("0xf89615f75c8161dc185c03020240905f6b66bad9")).toBe(
      "0x70a08231000000000000000000000000f89615f75c8161dc185c03020240905f6b66bad9",
    );
    expect(() => encodeBalanceOfCallData("0x1234")).toThrow(/expected 20-byte hex address/);
  });

  it("pins single- and multi-address calldata byte for byte", () => {
    const first = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
    const second = "0xf89615f75c8161dc185c03020240905f6b66bad9";
    expect(encodeAddressCallData("0x70a08231", first)).toBe(
      "0x70a08231000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    );
    expect(encodeAddressCallData("0xdd62ed3e", first, second)).toBe(
      `0xdd62ed3e${encodeAddress(first)}${encodeAddress(second)}`,
    );
  });

  it("rejects malformed selectors and owns non-throwing address normalization", () => {
    expect(() => encodeAddressCallData("0x1234", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"))
      .toThrow(/expected 4-byte hex selector/);
    expect(normalizeEvmAddress(" 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 ")).toBe(
      "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    );
    expect(normalizeEvmAddress("0x1234")).toBeNull();
  });
});
