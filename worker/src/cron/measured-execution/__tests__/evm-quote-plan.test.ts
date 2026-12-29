import { describe, expect, it, vi } from "vitest";

import type { EvmMulticall3Result } from "../../../lib/evm-rpc";
import {
  executeEvmQuotePlan,
  materializeEvmQuotePoint,
  type EvmQuotePlanItem,
  type EvmQuotePlanBatchInput,
} from "../evm-quote-plan";
import { createDexMeasuredExecutionRpcBudget } from "../profiles";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { canonicalEvmHash, decodeAddressResult } from "../../../lib/evm-abi-codec";
import {
  MAX_UINT64,
  MAX_UINT128,
  MAX_UINT256,
  rawAmountToUsdOrNull,
  usdToRawAmount,
} from "../fixed-point";

interface TestPlan extends EvmQuotePlanItem {
  value: number;
}

function plan(index: number, chain: string, blockNumber: number): TestPlan {
  const label = `${index}:target`;
  return {
    index,
    label,
    chain,
    blockNumber,
    blockHash: `0x${"ab".repeat(32)}`,
    value: index,
    call: {
      label,
      target: "0x1111111111111111111111111111111111111111",
      callData: "0x1234",
      allowFailure: true,
    },
  };
}

describe("EVM quote-plan executor", () => {
  it("groups pinned blocks inside at most three serialized chain lanes", async () => {
    let active = 0;
    let peak = 0;
    const activeByChain = new Map<string, number>();
    const executeMulticall = vi.fn(async (input: { chain: string; calls: readonly { label: string }[] }) => {
      active += 1;
      peak = Math.max(peak, active);
      activeByChain.set(input.chain, (activeByChain.get(input.chain) ?? 0) + 1);
      expect(activeByChain.get(input.chain)).toBe(1);
      await Promise.resolve();
      activeByChain.set(input.chain, activeByChain.get(input.chain)! - 1);
      active -= 1;
      return input.calls.map((call): EvmMulticall3Result => ({
        label: call.label,
        success: true,
        returnData: "0x01",
      }));
    });
    const plans = [
      plan(0, "ethereum", 1),
      plan(1, "ethereum", 2),
      plan(2, "base", 1),
      plan(3, "arbitrum", 1),
      plan(4, "polygon", 1),
    ];

    const outcomes = await executeEvmQuotePlan({
      plans,
      outcomes: plans.map(() => "pending"),
      chainRpcs: new Map(),
      spec: {
        batchSize: 1,
        executeMulticall,
        resolveResult: (item) => `ok:${item.value}`,
        materializeTransportFailure: () => "failed",
      },
    });

    expect(outcomes).toEqual(["ok:0", "ok:1", "ok:2", "ok:3", "ok:4"]);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("separates equal block numbers by hash through adaptive fragments and singleton recovery", async () => {
    const hashA = `0x${"aa".repeat(32)}` as const;
    const hashB = `0x${"bb".repeat(32)}` as const;
    const plans = [
      { ...plan(0, "ethereum", 10), blockHash: hashA },
      { ...plan(1, "ethereum", 10), blockHash: hashB },
      { ...plan(2, "ethereum", 10), blockHash: hashA },
    ];
    const seen: Array<[string | undefined, string[]]> = [];
    const outcomes = await executeEvmQuotePlan({
      plans, outcomes: plans.map(() => "pending"), chainRpcs: new Map(),
      spec: {
        batchSize: 8,
        adaptive: { failedAttemptAccounting: "all", unattemptedResult: "omit", retryFailedCallsIndividually: true },
        executeMulticall: async ({ calls, blockHash }) => {
          seen.push([blockHash, calls.map((call) => call.label)]);
          if (calls.length > 1) return null;
          return calls.map((call) => ({
            label: call.label, success: blockHash === hashA, returnData: "0x01" as const,
          }));
        },
        resolveResult: (_item, result) => result.success ? "a" : "b-refused",
        materializeTransportFailure: () => "unavailable",
      },
    });
    expect(outcomes).toEqual(["a", "b-refused", "a"]);
    expect(seen).toEqual([
      [hashA, ["0:target", "2:target"]], [hashA, ["0:target"]], [hashA, ["2:target"]],
      [hashB, ["1:target"]],
    ]);
  });

  it("maps labeled results instead of relying on RPC response order", async () => {
    const plans = [plan(0, "ethereum", 1), plan(1, "ethereum", 1)];
    const outcomes = await executeEvmQuotePlan({
      plans,
      outcomes: ["pending", "pending"],
      chainRpcs: new Map(),
      spec: {
        batchSize: 8,
        executeMulticall: async ({ calls }) => [...calls].reverse().map((call) => ({
          label: call.label,
          success: true,
          returnData: "0x01" as const,
        })),
        resolveResult: (item, result) => `${item.index}:${result.label}`,
        materializeTransportFailure: () => "failed",
      },
    });

    expect(outcomes).toEqual(["0:0:target", "1:1:target"]);
  });

  it("materializes a protocol preflight failure for the whole pinned-block group", async () => {
    const plans = [plan(0, "ethereum", 1), plan(1, "ethereum", 1)];
    const executeMulticall = vi.fn();
    const outcomes = await executeEvmQuotePlan({
      plans,
      outcomes: ["pending", "pending"],
      chainRpcs: new Map(),
      spec: {
        batchSize: 8,
        beforeBlock: async () => ({
          ok: false,
          materialize: (item) => `preflight-failed:${item.index}`,
        }),
        executeMulticall,
        resolveResult: () => "ok",
        materializeTransportFailure: () => "transport-failed",
      },
    });

    expect(executeMulticall).not.toHaveBeenCalled();
    expect(outcomes).toEqual(["preflight-failed:0", "preflight-failed:1"]);
  });

  it("isolates missing labels and null transports by pinned block and chain", async () => {
    const plans = [plan(0, "ethereum", 10), plan(1, "ethereum", 11),
      plan(2, "ethereum", 10), plan(3, "base", 10), plan(4, "ethereum", 12)];
    const executeMulticall = vi.fn(async ({ chain, blockNumber, calls }: EvmQuotePlanBatchInput) =>
      chain === "ethereum" && blockNumber === 11 ? null : calls
        .filter((call) => call.label !== "2:target")
        .map((call) => ({ label: call.label, success: true, returnData: "0x01" as const })),
    );
    const outcomes = await executeEvmQuotePlan({
      plans, outcomes: plans.map(() => "pending"), chainRpcs: new Map(),
      spec: { batchSize: 8, executeMulticall,
        resolveResult: (item) => `ok:${item.index}`,
        materializeTransportFailure: (item) => `failed:${item.index}` },
    });
    expect(outcomes).toEqual(["ok:0", "failed:1", "failed:2", "ok:3", "ok:4"]);
    expect(executeMulticall.mock.calls.map(([input]) => [
      input.chain, input.blockNumber, input.calls.map((call: { label: string }) => call.label),
    ]).sort()).toEqual([
      ["base", 10, ["3:target"]],
      ["ethereum", 10, ["0:target", "2:target"]],
      ["ethereum", 11, ["1:target"]],
      ["ethereum", 12, ["4:target"]],
    ]);
  });

  it.each(["before execution", "between batches"])("aborts %s without subsequent RPC work", async (when) => {
    const controller = new AbortController();
    const reason = new Error("cancel quote plan");
    if (when === "before execution") controller.abort(reason);
    const executeMulticall = vi.fn(async ({ calls }: EvmQuotePlanBatchInput) => {
      controller.abort(reason);
      return calls.map((call) => ({
        label: call.label, success: true, returnData: "0x01" as const,
      }));
    });
    await expect(executeEvmQuotePlan({
      plans: [plan(0, "ethereum", 10), plan(1, "ethereum", 10)],
      outcomes: ["pending", "pending"], chainRpcs: new Map(), signal: controller.signal,
      spec: { batchSize: 1, executeMulticall, resolveResult: () => "ok",
        materializeTransportFailure: () => "failed" },
    })).rejects.toThrow(reason);
    expect(executeMulticall).toHaveBeenCalledTimes(when === "before execution" ? 0 : 1);
  });

  it("rejects invalid batch sizes before executing work", async () => {
    const executeMulticall = vi.fn();
    for (const batchSize of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(executeEvmQuotePlan({
        plans: [plan(0, "ethereum", 10)], outcomes: ["pending"], chainRpcs: new Map(),
        spec: { batchSize, executeMulticall, resolveResult: () => "ok",
          materializeTransportFailure: () => "failed" },
      })).rejects.toThrow(TypeError);
    }
    expect(executeMulticall).not.toHaveBeenCalled();
  });

  it.each([
    ["request-budget-exhausted", { maxRequests: 0, deadlineOffsetMs: 60_000, reportsStop: true }],
    ["runtime-deadline-exceeded", { maxRequests: 100, deadlineOffsetMs: -1, reportsStop: false }],
  ] as const)("materializes an adaptive batch stopped by the budget as %s", async (reason, limits) => {
    const executeMulticall = vi.fn(async ({ onBudgetStop }: EvmQuotePlanBatchInput) => {
      if (limits.reportsStop) onBudgetStop?.("request-budget-exhausted");
      return null;
    });
    const plans = [plan(0, "ethereum", 10), plan(1, "ethereum", 10)];
    const outcomes = await executeEvmQuotePlan({
      plans,
      outcomes: plans.map(() => "pending"),
      chainRpcs: new Map(),
      rpcBudget: createDexMeasuredExecutionRpcBudget({
        maxRequests: limits.maxRequests,
        deadlineMs: Date.now() + limits.deadlineOffsetMs,
      }),
      spec: {
        batchSize: 8,
        adaptive: { failedAttemptAccounting: "all", unattemptedResult: "omit" },
        executeMulticall,
        resolveResult: (item) => `ok:${item.index}`,
        materializeTransportFailure: (item, stopReason) => `failed:${item.index}:${stopReason}`,
      },
    });

    expect(outcomes).toEqual([`failed:0:${reason}`, `failed:1:${reason}`]);
  });

  it("converts raw amounts to USD and clamps favorable execution cost at zero", () => {
    expect(materializeEvmQuotePoint({
      amountInRaw: 100_000_000n,
      amountOutRaw: 101_000_000n,
      callData: "0xABCD",
      returnData: "0xEF",
      tokenIn: { decimals: 6, referencePriceUsd: 1 },
      tokenOut: { decimals: 6, referencePriceUsd: 1 },
      adapterMetadata: { protocol: "test" },
    })).toMatchObject({
      inputUsd: 100,
      outputUsd: 101,
      costBps: 0,
      passesCostBound: true,
      callData: "0xabcd",
      returnData: "0xef",
    });
    // Exactly 98% output passes the 200 bps bound although the float cost reads above it.
    expect(materializeEvmQuotePoint({
      amountInRaw: 100_000_000_000n, amountOutRaw: 98_000_000_000n, callData: "0x01", returnData: "0x02",
      tokenIn: { decimals: 6, referencePriceUsd: 1 }, tokenOut: { decimals: 6, referencePriceUsd: 1 }, adapterMetadata: {},
    })).toMatchObject({ inputUsd: 100_000, outputUsd: 98_000, costBps: expect.closeTo(200, 9), passesCostBound: true });
  });
});

describe("measured-execution EVM codecs", () => {
  it.each([
    ["checksum address", "0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd", "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd"],
    ["uppercase hash", `0x${"AB".repeat(32)}`, `0x${"ab".repeat(32)}`],
  ])("canonicalizes %s", (_label, value, expected) => {
    expect(value.length === 42 ? canonicalEvmAddress(value) : canonicalEvmHash(value)).toBe(expected);
  });

  it.each([
    ["short address", "0x1234", canonicalEvmAddress],
    ["long address", `0x${"11".repeat(21)}`, canonicalEvmAddress],
    ["nonhex address", `0x${"gg".repeat(20)}`, canonicalEvmAddress],
    ["malformed hash", "0xnot-a-hash", canonicalEvmHash],
  ] as const)("rejects %s", (_label, value, validate) => {
    expect(validate(value)).toBeNull();
  });

  it("accepts the zero address and safely rejects malformed ABI results", () => {
    expect(canonicalEvmAddress(`  0x${"00".repeat(20)}  `)).toBe(`0x${"00".repeat(20)}`);
    expect(decodeAddressResult({ decode: () => `0x${"12".repeat(19)}` })).toBeNull();
    expect(decodeAddressResult({ decode: () => { throw new Error("malformed ABI return"); } })).toBeNull();
  });
});

describe("measured-execution fixed-point conversions", () => {
  it.each([
    [1, 6, 1, 1_000_000n],
    [1.25, 6, 1, 1_250_000n],
    [10, 18, 2, 5_000_000_000_000_000_000n],
    [0.000001, 6, 1, 1n],
  ])("converts %s USD at %s decimals and %s reference price", (usd, decimals, price, expected) => {
    expect(usdToRawAmount(usd, decimals, price)).toBe(expected);
  });

  it.each([
    [0, 6, 1],
    [-1, 6, 1],
    [Number.NaN, 6, 1],
    [1, -1, 1],
    [1, 256, 1],
    [1, 6.5, 1],
    [1, 6, 0],
    [1, 6, Number.POSITIVE_INFINITY],
  ])("rejects invalid USD conversion input %#", (usd, decimals, price) => {
    expect(usdToRawAmount(usd, decimals, price)).toBeNull();
  });

  it.each([
    [MAX_UINT64],
    [MAX_UINT128],
    [MAX_UINT256],
  ])("honors the raw amount ceiling %s", (maxRawAmount) => {
    expect(usdToRawAmount(Number(maxRawAmount + 1n), 0, 1, { maxRawAmount })).toBeNull();
  });

  it("honors an adapter-specific safe USD input ceiling", () => {
    const maxInputUsd = Number.MAX_SAFE_INTEGER / 1_000_000;
    expect(usdToRawAmount(maxInputUsd + 1, 6, 1, { maxInputUsd })).toBeNull();
  });

  it("accepts the exact representable ceiling but rejects one raw unit above", () => {
    expect(usdToRawAmount(10, 0, 1, { maxRawAmount: 10n })).toBe(10n);
    expect(usdToRawAmount(11, 0, 1, { maxRawAmount: 10n })).toBeNull();
  });

  it("distinguishes truncated USD and rounded-zero prices from representable values", () => {
    expect(usdToRawAmount(0.0000009, 6, 1)).toBeNull();
    expect(usdToRawAmount(1, 0, 0.000000004)).toBeNull();
    expect(usdToRawAmount(1, 0, 0.000000005)).toBe(100_000_000n);
  });

  it("fails closed on nonfinite prices and overflowing finite intermediates", () => {
    for (const price of [NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
      expect(rawAmountToUsdOrNull(1n, 6, price)).toBeNull();
    }
    expect(usdToRawAmount(Number.MAX_VALUE, 6, 1)).toBeNull();
    expect(usdToRawAmount(1, 6, Number.MAX_VALUE)).toBeNull();
    expect(rawAmountToUsdOrNull(10n ** 400n, 0, 1)).toBeNull();
  });

  it("preserves checked and unchecked raw-to-USD behavior", () => {
    expect(rawAmountToUsdOrNull(1_250_000n, 6, 1)).toBe(1.25);
    expect(rawAmountToUsdOrNull(0n, 6, 1)).toBe(0);
    expect(rawAmountToUsdOrNull(-1n, 6, 1)).toBeNull();
    expect(rawAmountToUsdOrNull(1n, -1, 1)).toBeNull();
    expect(rawAmountToUsdOrNull(1n, 6, 0)).toBeNull();
  });
});
