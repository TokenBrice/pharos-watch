import { afterEach, describe, expect, it, vi } from "vitest";
import { TRON_RPC_BLOCK_CONTEXT_MAX_RESPONSE_BYTES, TRON_RPC_MAX_RESPONSE_BYTES,
  TRON_SOLID_HEAD_MAX_AGE_MS, TRON_SOLID_HEAD_MAX_FUTURE_MS } from "@shared/lib/tron-jsonrpc";
import { createDwellirNativeCapability } from "../dwellir-native";
import type { RateLimitedFetch } from "../evm-logs";
import { TronJsonRpcReader } from "../tron-jsonrpc";
import * as providerBudget from "../rpc-provider-budget";
import { blacklistAddressSpellings, normalizeTronAddress, tronBase58ToHex, tronHexAddressToBase58 } from "../tron-address";
import usdtTetherCoin from "@shared/data/stablecoins/coins/usdt-tether.json";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { IssuerNativeLiabilityScope } from "@shared/types/live-reserve-adapter-declarations";
import { buildChainRpcs } from "../chain-registry";
import {
  fetchEvmCallHexAtBlock, fetchEvmCodeStatusAtBlock, fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmRpcBatch, fetchEvmRpcBatchDetailed, fetchEvmStorageAtBlock, fetchJsonRpcHexAtUrl,
} from "../evm-rpc";
import { transferMaterialityObserverResolvesRpc } from "../safety-score-v9/transfer-materiality-observer";
import { pinnedBlockPlan } from "../../cron/reserve-adapters/evm-observation-plan";
import { fetchTronErc20TotalSupply } from "../../cron/reserve-adapters/onchain";
import { aggregateScopedLiabilitySupply, evaluateLiabilityCoverage } from "../../cron/reserve-adapters/multichain-supply";
import { runPinnedBlockCapture } from "../../cron/dex-liquidity/evm-capture-helpers";

const ADDRESS = "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c";
const TOPIC = "0x42e160154868087d6bfdc0ca23d96a1c1cfa32f1b72ba9ba27b69b98a0d819dc";
const quantity = (value: number) => `0x${value.toString(16)}`;
const hash = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;

interface RpcRequest { id: number; method: string; params: unknown[] }
interface Filter { fromBlock: string; toBlock: string; address?: string; topics?: string[][] }

function log(blockNumber: number, logIndex = 0, transactionIndex = 0) {
  return {
    address: ADDRESS, topics: [TOPIC], data: "0x", removed: false,
    blockNumber: quantity(blockNumber), blockHash: hash(blockNumber),
    transactionHash: hash(100 + transactionIndex), transactionIndex: quantity(transactionIndex), logIndex: quantity(logIndex),
  };
}

function harness(options: {
  head?: number;
  tip?: number;
  limit?: number;
  native?: boolean;
  gridAllowed?: boolean;
  rateLimit?: RateLimitedFetch;
  nowMs?: number;
  deadlineMs?: number;
  timestamp?: (number: number) => number;
  respond?: (url: string, body: RpcRequest) => Response | undefined;
  logs?: (filter: Filter, request: RpcRequest) => Response | unknown[];
} = {}) {
  const head = options.head ?? 25_000;
  const timestamp = options.timestamp ?? ((number: number) => 1_000 + number * 3);
  vi.spyOn(Date, "now").mockReturnValue(options.nowMs ?? timestamp(head) * 1000);
  const ranges: Array<[number, number]> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const request: RpcRequest = JSON.parse(String(init?.body));
    const custom = options.respond?.(url, request);
    if (custom) return custom;
    if (url.endsWith("/walletsolidity/getnowblock")) return Response.json({
      blockID: hash(head).slice(2), block_header: { raw_data: { number: head, timestamp: timestamp(head) * 1000 } },
    });
    let result: unknown;
    if (request.method === "eth_blockNumber") result = quantity(options.tip ?? head + 20);
    else if (request.method === "eth_getBlockByNumber") {
      const number = Number(request.params[0]);
      result = { number: quantity(number), hash: hash(number), timestamp: quantity(timestamp(number)) };
    } else if (request.method === "eth_getLogs") {
      const filter = request.params[0] as Filter;
      ranges.push([Number(filter.fromBlock), Number(filter.toBlock)]);
      result = options.logs?.(filter, request) ?? [];
      if (result instanceof Response) return result;
    } else throw new Error(`Unexpected test RPC method: ${request.method}`);
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(providerBudget, "recordDwellirCredits").mockImplementation(() => {});
  const budget = { count: 0, limit: options.limit ?? 100 };
  const controller = new AbortController();
  const reader = new TronJsonRpcReader({
    dwellirNative: options.native === false ? undefined : createDwellirNativeCapability("test-dwellir-key"),
    trongridApiKey: "test-trongrid-key", trongridAllowed: options.gridAllowed ?? false,
    budget, deadlineMs: options.deadlineMs ?? Date.now() + 30_000, signal: controller.signal, rateLimit: options.rateLimit ?? ((fn) => fn()),
  });
  return { reader, budget, controller, fetcher, ranges };
}

describe("Tron JSON-RPC contiguous log coverage", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("reuses the validated head and charges only the supplied config budget", async () => {
    const { reader, budget } = harness();
    await reader.getSolidHead();
    const configBudget = { count: 0, limit: 1 };
    const configReader = reader.withBudget(configBudget);
    expect(await configReader.getLogs(ADDRESS, [TOPIC], 1, 2)).toMatchObject({ complete: true });
    expect(await configReader.getLogs(ADDRESS, [TOPIC], 3, 4)).toMatchObject({
      complete: false, reason: "tron-rpc-budget-exhausted",
    });
    expect(budget.count).toBe(3);
    expect(configBudget.count).toBe(1);
    expect(reader.calls).toEqual({ dwellir: 4, trongrid: 0 });
    expect(configReader.calls).toBe(reader.calls);
  });

  it("reuses the fallback head and failed-provider state across scans", async () => {
    const { reader, budget } = harness({ gridAllowed: true, respond: (url, request) =>
      url.includes("dwellir") && request.method === "eth_getLogs" ? new Response("unavailable", { status: 503 }) : undefined,
    });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 2)).toMatchObject({ complete: true });
    expect(reader.calls).toEqual({ dwellir: 4, trongrid: 2 });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 3, 4)).toMatchObject({ complete: true });
    expect(reader.calls).toEqual({ dwellir: 4, trongrid: 3 });
    expect(budget.count).toBe(7);
    expect(reader.failures).toEqual(["dwellir:tron-rpc-transport-error"]);
  });

  it("bounds every inclusive span to 10,000 and clamps the scan to the solidified head", async () => {
    const { reader, budget, ranges } = harness();
    expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 30_000)).toEqual({
      logs: [], scannedToBlock: 25_000, complete: true, reason: null, maxSplitDepth: 0,
    });
    expect(ranges).toEqual([[1, 10_000], [10_001, 20_000], [20_001, 25_000]]);
    expect(budget.count).toBe(6);
    expect(reader.calls).toEqual({ dwellir: 6, trongrid: 0 });
    expect(providerBudget.recordDwellirCredits).toHaveBeenCalledTimes(6);
  });

  it("splits range errors left first and retains only the proven frontier when the right half fails", async () => {
    const { reader, ranges } = harness({ logs: (filter, request) => {
      const from = Number(filter.fromBlock);
      const to = Number(filter.toBlock);
      if (from === 1 && to === 4) return Response.json({ jsonrpc: "2.0", id: request.id,
        error: { code: -32005, message: "block range too large" } });
      if (from === 3) return Response.json({ jsonrpc: "2.0", id: request.id,
        error: { code: -32603, message: "unavailable" } });
      return [log(1)];
    } });
    const result = await reader.getLogs(ADDRESS, [TOPIC], 1, 4);
    expect(result).toMatchObject({ scannedToBlock: 2, complete: false,
      reason: "tron-rpc-providers-unavailable", maxSplitDepth: 1 });
    expect(result.logs.map((entry) => entry.blockNumber)).toEqual([1]);
    expect(ranges).toEqual([[1, 4], [1, 2], [3, 4]]);
  });

  it("splits oversized response bodies without increasing the intake cap", async () => {
    const responses: Response[] = [];
    const { reader, ranges } = harness({ logs: (filter) => {
      if (Number(filter.toBlock) - Number(filter.fromBlock) === 3) {
        const response = new Response(" ".repeat(TRON_RPC_MAX_RESPONSE_BYTES + 1));
        responses.push(response);
        return response;
      }
      return [log(Number(filter.fromBlock))];
    } });
    const result = await reader.getLogs(ADDRESS, [TOPIC], 1, 4);
    expect(result).toMatchObject({ scannedToBlock: 4, complete: true, reason: null, maxSplitDepth: 1 });
    expect(result.logs.map((entry) => entry.blockNumber)).toEqual([1, 3]);
    expect(ranges).toEqual([[1, 4], [1, 2], [3, 4]]);
    expect(responses[0].bodyUsed).toBe(true);
  });

  it("stops at an unsplittable single block without advancing over it", async () => {
    const { reader, ranges } = harness({ logs: (_filter, request) => Response.json({
      jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "result limit" },
    }) });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 4, 4)).toMatchObject({
      logs: [], scannedToBlock: 3, complete: false, reason: "tron-rpc-provider-error", maxSplitDepth: 0,
    });
    expect(ranges).toEqual([[4, 4]]);
  });

  it.each(["range", "body"])("retains the provider failure for a terminal single-block %s limit", async (kind) => {
    const { reader } = harness({ native: false, gridAllowed: true, logs: (_filter, request) => kind === "body"
      ? new Response("x".repeat(TRON_RPC_MAX_RESPONSE_BYTES + 1))
      : Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "result limit" } }),
    });
    const result = await reader.getLogs(ADDRESS, [TOPIC], 4, 4);
    expect(result).toMatchObject({ complete: false, scannedToBlock: 3 });
    expect(reader.failures).toEqual([`trongrid:${result.reason}`]);
  });

  it("counts head reads and split attempts against the same budget", async () => {
    const { reader, budget, fetcher, ranges } = harness({ limit: 4 });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 20_000)).toMatchObject({
      scannedToBlock: 10_000, complete: false, reason: "tron-rpc-budget-exhausted",
    });
    expect(ranges).toEqual([[1, 10_000]]);
    expect(budget.count).toBe(4);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("does not manufacture an above-head frontier for a future starting block", async () => {
    const { reader, ranges } = harness({ head: 10 });
    const result = await reader.getLogs(ADDRESS, [TOPIC], 20, 30);
    expect(result.scannedToBlock).toBeLessThanOrEqual(10);
    expect(result.complete).toBe(false);
    expect(result.reason).toBe("tron-rpc-above-solid-head");
    expect(ranges).toEqual([]);
  });

  it.each([
    { address: "not-an-address", topics: [TOPIC], from: 1, to: 2 },
    { address: ADDRESS, topics: ["0x12"], from: 1, to: 2 },
    { address: ADDRESS, topics: [], from: 1, to: 2 },
    { address: ADDRESS, topics: Array(17).fill(TOPIC), from: 1, to: 2 },
    { address: ADDRESS, topics: [TOPIC], from: -1, to: 2 },
    { address: ADDRESS, topics: [TOPIC], from: 3, to: 2 },
    { address: ADDRESS, topics: [TOPIC], from: 1, to: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects malformed filters before network intake: $from..$to $address", async ({ address, topics, from, to }) => {
    const { reader, fetcher } = harness();
    await expect(reader.getLogs(address, topics, from, to)).rejects.toThrow("tron-rpc-invalid-filter");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { address: `0x${"ab".repeat(20)}` }, { topics: [hash(7)] }, { blockNumber: "0x14" },
    { removed: true }, { data: "0x1" }, { transactionIndex: "0xffffffffffffffff" }, { blockHash: "0x12" },
  ])("rejects mismatching or malformed log data without admitting the range: %j", async (patch) => {
    const { reader } = harness({ logs: () => [{ ...log(10), ...patch }] });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 10, 14)).toMatchObject({
      logs: [], scannedToBlock: 9, complete: false, reason: "tron-rpc-providers-unavailable",
    });
    expect(reader.failures).toContain("dwellir:tron-rpc-invalid-log");
  });

  it("rejects duplicate block-global log identities", async () => {
    const { reader } = harness({ logs: () => [log(10), log(10)] });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 10, 10)).toMatchObject({
      logs: [], scannedToBlock: 9, complete: false, reason: "tron-rpc-providers-unavailable",
    });
    expect(reader.failures).toContain("dwellir:tron-rpc-invalid-log");
  });
});

describe("Tron JSON-RPC transport and head evidence", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(["too many requests", "limit exceeded", "rate limit exceeded", "range rejected: request rate limit exceeded", "unavailable", ""])(
    "falls back without splitting a -32005 provider error: %s", async (message) => {
      const { reader, budget, ranges } = harness({ gridAllowed: true, respond: (url, request) =>
        url.includes("dwellir") && request.method === "eth_getLogs"
          ? Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32005, message } }) : undefined,
      });
      expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 10_000)).toMatchObject({
        complete: true, scannedToBlock: 10_000, maxSplitDepth: 0,
      });
      expect(ranges).toEqual([[1, 10_000]]);
      expect(budget.count).toBe(6);
      expect(reader.calls).toEqual({ dwellir: 4, trongrid: 2 });
      expect(reader.failures).toEqual(["dwellir:tron-rpc-provider-error"]);
    },
  );

  it.each(["body", "range"])("uses fallback for a single-block %s limit that cannot split", async (kind) => {
    const { reader } = harness({ gridAllowed: true, respond: (url, request) =>
      url.includes("dwellir") && request.method === "eth_getLogs"
        ? kind === "body" ? new Response(" ".repeat(TRON_RPC_MAX_RESPONSE_BYTES + 1))
          : Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "result limit" } }) : undefined,
    });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 1)).toMatchObject({
      complete: true, scannedToBlock: 1, maxSplitDepth: 0,
    });
    expect(reader.calls).toEqual({ dwellir: 4, trongrid: 2 });
    expect(reader.failures).toEqual([kind === "body" ? "dwellir:tron-rpc-body-too-large" : "dwellir:tron-rpc-provider-error"]);
  });

  it.each([
    [TRON_SOLID_HEAD_MAX_AGE_MS, true, null],
    [TRON_SOLID_HEAD_MAX_AGE_MS + 1, false, "tron-rpc-stale-solid-head"],
    [-TRON_SOLID_HEAD_MAX_FUTURE_MS, true, null],
    [-TRON_SOLID_HEAD_MAX_FUTURE_MS - 1, false, "tron-rpc-future-solid-head"],
  ] as const)("checks solid-head age %sms against the collection clock", async (ageMs, accepted, reason) => {
    const { reader, ranges } = harness({ nowMs: 76_000_000 + ageMs });
    if (accepted) await expect(reader.getSolidHead()).resolves.toMatchObject({ number: 25_000 });
    else {
      await expect(reader.getSolidHead()).rejects.toThrow(reason!);
      expect(reader.failures).toEqual([`dwellir:${reason}`]);
      expect(ranges).toEqual([]);
    }
  });

  it("rejects stale Dwellir evidence and validates a fresh fallback solid head", async () => {
    const { reader } = harness({ gridAllowed: true, respond: (url) =>
      url.includes("dwellir") && url.endsWith("/walletsolidity/getnowblock")
        ? Response.json({ blockID: hash(25_000).slice(2), block_header: {
          raw_data: { number: 25_000, timestamp: 76_000_000 - TRON_SOLID_HEAD_MAX_AGE_MS - 1 },
        } }) : undefined,
    });
    await expect(reader.getLogs(ADDRESS, [TOPIC], 1, 2)).resolves.toMatchObject({ complete: true });
    expect(reader.failures).toEqual(["dwellir:tron-rpc-stale-solid-head"]);
    expect(reader.calls).toEqual({ dwellir: 1, trongrid: 4 });
  });

  it("retains both provider reasons when all solid heads are stale", async () => {
    const { reader, fetcher } = harness({ gridAllowed: true, nowMs: 76_000_000 + TRON_SOLID_HEAD_MAX_AGE_MS + 1 });
    await expect(reader.getLogs(ADDRESS, [TOPIC], 1, 2)).rejects.toThrow("tron-rpc-stale-solid-head");
    expect(reader.failures).toEqual(["dwellir:tron-rpc-stale-solid-head", "trongrid:tron-rpc-stale-solid-head"]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("revalidates and refreshes an expired cached solid head", async () => {
    let currentHead = 25_000;
    const { reader, fetcher } = harness({ deadlineMs: 80_000_000, respond: (url, request) => {
      if (url.endsWith("/walletsolidity/getnowblock")) return Response.json({
        blockID: hash(currentHead).slice(2), block_header: { raw_data: {
          number: currentHead, timestamp: (1000 + 3 * currentHead) * 1000,
        } },
      });
      if (request.method === "eth_blockNumber") return Response.json({ jsonrpc: "2.0", id: request.id, result: quantity(currentHead + 20) });
      return undefined;
    } });
    await expect(reader.getSolidHead()).resolves.toMatchObject({ number: 25_000 });
    vi.spyOn(Date, "now").mockReturnValue(76_000_000 + TRON_SOLID_HEAD_MAX_AGE_MS + 1);
    currentHead = 25_201;
    await expect(reader.getSolidHead()).resolves.toMatchObject({ number: currentHead });
    expect(reader.failures).toEqual(["cached:tron-rpc-stale-solid-head"]);
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it.each([
    [TRON_SOLID_HEAD_MAX_AGE_MS + 1, "tron-rpc-stale-solid-head"],
    [-TRON_SOLID_HEAD_MAX_FUTURE_MS - 1, "tron-rpc-future-solid-head"],
  ] as const)("surfaces cached freshness failure %s when both refresh providers fail", async (ageMs, reason) => {
    let failRefresh = false;
    const { reader, fetcher } = harness({ gridAllowed: true, deadlineMs: 80_000_000,
      respond: () => failRefresh ? new Response("unavailable", { status: 503 }) : undefined,
    });
    await expect(reader.getSolidHead()).resolves.toMatchObject({ number: 25_000 });
    vi.spyOn(Date, "now").mockReturnValue(76_000_000 + ageMs);
    failRefresh = true;
    await expect(reader.getSolidHead()).rejects.toThrow(reason);
    expect(reader.failures).toEqual([`cached:${reason}`, "dwellir:tron-rpc-transport-error", "trongrid:tron-rpc-transport-error"]);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("does not reuse an older attempt's freshness failure for an unrelated head failure", async () => {
    let failGridHead = false;
    const { reader } = harness({ gridAllowed: true, respond: (url, request) => {
      if (url.includes("dwellir") && url.endsWith("/walletsolidity/getnowblock")) return Response.json({
        blockID: hash(25_000).slice(2), block_header: { raw_data: {
          number: 25_000, timestamp: 76_000_000 - TRON_SOLID_HEAD_MAX_AGE_MS - 1,
        } },
      });
      if (failGridHead || request.method === "eth_blockNumber") return new Response("unavailable", { status: 503 });
      return undefined;
    } });
    await expect(reader.getSolidHead()).rejects.toThrow("tron-rpc-stale-solid-head");
    failGridHead = true;
    await expect(reader.getSolidHead()).rejects.toThrow("tron-rpc-providers-unavailable");
  });

  it("falls back to TronGrid with its own header and stops retrying the failed primary in this reader", async () => {
    const { reader, fetcher, budget } = harness({ gridAllowed: true,
      respond: (url) => url.includes("dwellir.com") ? new Response("unavailable", { status: 503 }) : undefined,
    });
    await expect(reader.getLogs(ADDRESS, [TOPIC], 10, 20)).resolves.toMatchObject({ complete: true });
    expect(reader.calls).toEqual({ dwellir: 1, trongrid: 4 });
    expect(budget.count).toBe(5);
    expect(fetcher.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).method === "eth_blockNumber")).toHaveLength(1);
    for (const [url, init] of fetcher.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(init?.redirect).toBe("manual");
      if (String(url).includes("dwellir.com")) {
        expect(headers.get("X-Api-Key")).toBe("test-dwellir-key");
        expect(headers.has("TRON-PRO-API-KEY")).toBe(false);
      } else {
        expect(headers.get("TRON-PRO-API-KEY")).toBe("test-trongrid-key");
        expect(headers.has("X-Api-Key")).toBe(false);
      }
    }
  });

  it("retries malformed successful primary log responses through TronGrid", async () => {
    const { reader, budget } = harness({ gridAllowed: true,
      respond: (url, request) => url.includes("dwellir.com") && request.method === "eth_getLogs"
        ? Response.json({ jsonrpc: "2.0", id: request.id, result: [{ ...log(10), address: "0x12" }] })
        : undefined,
      logs: () => [log(10)],
    });
    const result = await reader.getLogs(ADDRESS, [TOPIC], 10, 10);
    expect(result).toMatchObject({ complete: true, scannedToBlock: 10, reason: null });
    expect(result.logs).toHaveLength(1);
    expect(reader.failures).toEqual(["dwellir:tron-rpc-invalid-log"]);
    expect(reader.calls).toEqual({ dwellir: 4, trongrid: 2 });
    expect(budget.count).toBe(6);
  });

  it.each(["behind", "unavailable"])("does not accept empty fallback coverage when TronGrid's own head is %s", async (state) => {
    const { reader, fetcher, budget } = harness({ gridAllowed: true, respond: (url, request) => {
      if (url.includes("dwellir") && request.method === "eth_getLogs"
        && Number((request.params[0] as Filter).fromBlock) === 10_001) {
        return new Response("unavailable", { status: 503 });
      }
      if (url.includes("trongrid") && request.method === "eth_blockNumber") {
        return Response.json({ jsonrpc: "2.0", id: request.id, ...(state === "behind"
          ? { result: quantity(15_000) } : { error: { code: -32603, message: "unavailable" } }) });
      }
      return undefined;
    } });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 20_000)).toMatchObject({
      logs: [], scannedToBlock: 10_000, complete: false, reason: "tron-rpc-providers-unavailable",
    });
    expect(reader.calls).toEqual({ dwellir: 5, trongrid: 1 });
    expect(budget.count).toBe(6);
    expect(reader.failures).toContain(state === "behind"
      ? "trongrid:tron-rpc-fallback-head-behind" : "trongrid:tron-rpc-provider-error");
    expect(fetcher.mock.calls.filter(([url, init]) => String(url).includes("trongrid")
      && JSON.parse(String(init?.body)).method === "eth_getLogs")).toHaveLength(0);
  });

  it("charges fallback-head evidence before admitting logs under the active scan budget", async () => {
    const { reader, fetcher, budget } = harness({ gridAllowed: true, limit: 5,
      respond: (url, request) => url.includes("dwellir") && request.method === "eth_getLogs"
        ? new Response("unavailable", { status: 503 }) : undefined,
    });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 2)).toMatchObject({
      logs: [], scannedToBlock: 0, complete: false, reason: "tron-rpc-budget-exhausted",
    });
    expect(budget.count).toBe(5);
    expect(reader.calls).toEqual({ dwellir: 4, trongrid: 1 });
    expect(fetcher.mock.calls.filter(([url, init]) => String(url).includes("trongrid")
      && JSON.parse(String(init?.body)).method === "eth_getLogs")).toHaveLength(0);
  });

  it("checks the fallback head outside the serial limiter callback", async () => {
    let active = false;
    const { reader } = harness({ gridAllowed: true,
      respond: (url, request) => url.includes("dwellir") && request.method === "eth_getLogs"
        ? new Response("unavailable", { status: 503 }) : undefined,
      rateLimit: async (fn) => {
        if (active) throw new Error("nested serial limiter");
        active = true;
        try { return await fn(); } finally { active = false; }
      },
    });
    expect(await reader.getLogs(ADDRESS, [TOPIC], 1, 2)).toMatchObject({ complete: true });
    expect(reader.calls).toEqual({ dwellir: 4, trongrid: 2 });
  });

  it("refuses an inconsistent solidified header", async () => {
    const { reader } = harness({ respond: (_url, request) => request.method === "eth_getBlockByNumber"
      ? Response.json({ jsonrpc: "2.0", id: request.id, result: {
        number: request.params[0], hash: hash(99), timestamp: quantity(76_000),
      } }) : undefined });
    await expect(reader.getSolidHead()).rejects.toThrow("tron-rpc-solid-head-mismatch");
  });

  it("refuses a JSON-RPC tip behind the claimed solidified head", async () => {
    const { reader } = harness({ head: 10, tip: 9 });
    await expect(reader.getSolidHead()).rejects.toThrow("tron-rpc-providers-unavailable");
    expect(reader.failures).toContain("dwellir:tron-rpc-head-mismatch");
  });

  it("finds the first block at or after a timestamp using actual headers and reuses the head", async () => {
    const times = [100, 103, 109, 109, 115, 121, 130, 140, 146];
    const { reader, fetcher } = harness({ head: 8, timestamp: (number) => times[number] });
    expect(await reader.findBlockAtTimestamp(109_000)).toBe(2);
    expect(await reader.findBlockAtTimestamp(109_001)).toBe(4);
    expect(await reader.findBlockAtTimestamp(146_001)).toBe(9);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/walletsolidity/getnowblock"))).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).method === "eth_blockNumber")).toHaveLength(1);
  });

  it("uses two nearby headers to locate a nominal six-hour cursor on a mature chain", async () => {
    const head = 87_500_000;
    const { reader, fetcher } = harness({ head });
    expect(await reader.findBlockAtTimestamp((1000 + (head - 7200) * 3) * 1000)).toBe(head - 7200);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it.each([2, 4])("widens a missed nominal bracket for an observed %ss block interval", async (interval) => {
    const head = 100_000;
    const { reader, fetcher } = harness({ head, timestamp: (number) => 1000 + number * interval });
    expect(await reader.findBlockAtTimestamp((1000 + 92_800 * interval) * 1000 + 1)).toBe(92_801);
    const reads = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
      .filter((request) => request.method === "eth_getBlockByNumber").map((request) => Number(request.params[0]));
    expect(reads.every((number) => number > 80_000)).toBe(true);
  });

  it("does not fetch or charge after parent cancellation", async () => {
    const { reader, controller, fetcher, budget } = harness();
    controller.abort(new Error("test-cancelled"));
    await expect(reader.getSolidHead()).rejects.toThrow("test-cancelled");
    expect(fetcher).not.toHaveBeenCalled();
    expect(budget.count).toBe(0);
  });
});

describe("Tron transaction-local event identities", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each([true, false])("streams full block context over128KiB with native=%s", async (native) => {
    const context = Array.from({ length: 400 }, (_, index) => log(2, index));
    const { reader } = harness({ native, gridAllowed: !native, head: 3, logs: () => context });
    expect(JSON.stringify(context).length).toBeGreaterThan(TRON_RPC_MAX_RESPONSE_BYTES);
    const positions = await reader.getTransactionLogIndices(2);
    expect(positions.size).toBe(400);
    expect(positions.get(399)).toBe(399);
  });

  it.each([true, false])("rejects streamed block context beyond2MiB with native=%s", async (native) => {
    let cancelled = false;
    const { reader } = harness({ native, gridAllowed: !native, head: 3, logs: () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(TRON_RPC_BLOCK_CONTEXT_MAX_RESPONSE_BYTES / 2)); },
      cancel() { cancelled = true; },
    }), { headers: { "Content-Length": "1" } }) });
    await expect(reader.getTransactionLogIndices(2)).rejects.toThrow("tron-rpc-body-too-large");
    expect(cancelled).toBe(true);
    expect(reader.failures).toEqual([`${native ? "dwellir" : "trongrid"}:tron-rpc-body-too-large`]);
  });

  it("derives local ordinals from all logs, including preceding logs from another contract", async () => {
    const { reader, fetcher } = harness({ head: 3, logs: (filter) => filter.address ? [log(2, 2, 1)] : [
      log(2, 0, 0), { ...log(2, 1, 1), address: `0x${"ab".repeat(20)}` }, log(2, 2, 1),
    ] });
    const selected = (await reader.getLogs(ADDRESS, [TOPIC], 2, 2)).logs;
    expect(await reader.getTransactionLogIndices(2, selected)).toEqual(new Map([[0, 0], [1, 0], [2, 1]]));
    const request = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
      .find((entry) => entry.method === "eth_getLogs" && !entry.params[0].address);
    expect(request.params).toEqual([{ fromBlock: "0x2", toBlock: "0x2" }]);
  });

  it.each([[], [{ ...log(2), data: "0x00" }]])("rejects block context that does not reproduce a selected event %#", async (...context) => {
    const { reader } = harness({ head: 3, logs: (filter) => filter.address ? [log(2)] : context });
    const selected = (await reader.getLogs(ADDRESS, [TOPIC], 2, 2)).logs;
    await expect(reader.getTransactionLogIndices(2, selected)).rejects.toThrow("tron-rpc-block-context-mismatch");
  });

  it.each([
    [log(2, 0), log(2, 2)],
    [{ ...log(2), blockHash: hash(99) }],
    [log(2, 0, 1), log(2, 1, 0)],
    [log(2, 0, 1), { ...log(2, 1, 1), transactionHash: hash(99) }],
    [log(2, 0, 1), { ...log(2, 1, 2), transactionHash: hash(101) }],
    [log(2, 0, 1), log(2, 1, 2), { ...log(2, 2, 3), transactionHash: hash(101) }],
  ])("fails closed on incomplete or inconsistent block context %#", async (...logs) => {
    const { reader } = harness({ head: 3, logs: () => logs });
    await expect(reader.getTransactionLogIndices(2)).rejects.toThrow("tron-rpc-incomplete-block-context");
  });

  it("refuses transaction identity context above the solidified head", async () => {
    const { reader, ranges } = harness({ head: 3 });
    await expect(reader.getTransactionLogIndices(4)).rejects.toThrow("tron-rpc-above-solid-head");
    expect(ranges).toEqual([]);
  });
});

describe("tron-address", () => {
  it.each(["0x2004662f694f30fd269e4cccba222654b5f0538b", "412004662f694f30fd269e4cccba222654b5f0538b", "TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa"])(
    "joins equivalent historical spellings without case-folding Base58: %s", async (address) => {
      expect(await blacklistAddressSpellings("tron", address)).toEqual([
        "0x2004662f694f30fd269e4cccba222654b5f0538b", "412004662f694f30fd269e4cccba222654b5f0538b", "TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa",
      ]);
    },
  );

  it("encodes Tron hex addresses to base58", async () => {
    await expect(tronHexAddressToBase58("0x2004662f694f30fd269e4cccba222654b5f0538b")).resolves.toBe(
      "TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa",
    );
  });

  it("decodes Tron base58 addresses to normalized hex", async () => {
    await expect(tronBase58ToHex("TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa")).resolves.toBe(
      "0x2004662f694f30fd269e4cccba222654b5f0538b",
    );
  });

  it("rejects invalid Base58 alphabets and altered checksums", async () => {
    await expect(tronBase58ToHex("TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2A0")).resolves.toBeNull();
    await expect(tronBase58ToHex("TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Ab")).resolves.toBeNull();
  });

  it("rejects valid-checksum payloads with the wrong network or length", async () => {
    // Independently Base58Check-encoded: 0x42 + 20 bytes, and 0x41 + 19 bytes.
    await expect(tronBase58ToHex("TcE6sxwFr3uQ5o66Rxp3qySiDQGmGF16bz")).resolves.toBeNull();
    await expect(tronBase58ToHex("6wMH4bMcNinf8777tZ47RfL1p6ttPeGYP")).resolves.toBeNull();
  });

  it("normalizes whitespace and hex case without changing the address", async () => {
    await expect(normalizeTronAddress("  0X2004662F694F30FD269E4CCCBA222654B5F0538B  "))
      .resolves.toBe("0x2004662f694f30fd269e4cccba222654b5f0538b");
    await expect(normalizeTronAddress(" TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa "))
      .resolves.toBe("0x2004662f694f30fd269e4cccba222654b5f0538b");
  });

  it("rejects invalid hex lengths", async () => {
    for (const address of ["0x" + "a".repeat(39), "41" + "a".repeat(41)]) {
      await expect(tronHexAddressToBase58(address)).resolves.toBeNull();
      await expect(normalizeTronAddress(address)).resolves.toBeNull();
    }
  });

  it("rejects correctly sized non-hex addresses before normalization or encoding", async () => {
    for (const prefix of ["0x", "41"]) {
      const address = prefix + "g".repeat(40);
      await expect(normalizeTronAddress(address)).resolves.toBeNull();
      await expect(tronHexAddressToBase58(address)).resolves.toBeNull();
    }
  });
});

const USDT_COIN = usdtTetherCoin as unknown as ReserveAdapterCoin;
const USDT_TRON_CONTRACT = USDT_COIN.contracts!.find((row) => row.chain === "tron")!;

const PINNED_ADDRESS = "0x0000000000000000000000000000000000000001";
const HASH = `0x${"a".repeat(64)}` as const;
const WORD = `0x${"0".repeat(63)}1`;
const signal = new AbortController().signal;
function network() {
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const payload: unknown = JSON.parse(String(init?.body));
    if (Array.isArray(payload)) return Response.json(payload.map((row: { id: number }) => ({ id: row.id, result: WORD })));
    if (payload && typeof payload === "object" && "id" in payload) return Response.json({ id: payload.id, result: WORD });
    throw new Error("Unexpected JSON-RPC request fixture");
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

describe("TRON historical-state admission", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each([100, "latest"] as const)("rejects block/hash TRON state reads at %s before accepting a provider result", async block => {
    const fetcher = network();
    const options = { chainRpcs: buildChainRpcs(), stateBlockHash: HASH, multicallFallbackBlockHash: HASH };
    expect(await fetchEvmCallHexAtBlock("tron", PINNED_ADDRESS, "0x18160ddd", block, options)).toBeNull();
    expect(await fetchEvmCodeStatusAtBlock("tron", PINNED_ADDRESS, block, options)).toEqual({ status: "unavailable" });
    expect(await fetchEvmStorageAtBlock("tron", PINNED_ADDRESS, HASH, block, options)).toBeNull();
    expect(await fetchEvmMulticall3Aggregate3AtBlock("tron", [{ label: "supply", target: PINNED_ADDRESS, callData: "0x18160ddd" }], block, options)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects numbered calls without a hash and whole mixed pinned batches", async () => {
    const fetcher = network();
    const chainRpcs = buildChainRpcs();
    expect(await fetchEvmCallHexAtBlock("tron", PINNED_ADDRESS, "0x18160ddd", 100, { chainRpcs })).toBeNull();
    const calls = [
      { method: "eth_getBlockByNumber", params: ["0x64", false] },
      { method: "eth_call", params: [{ to: PINNED_ADDRESS, data: "0x18160ddd" }, { blockNumber: "0x64" }] },
    ];
    expect(await fetchEvmRpcBatch("tron", calls, { chainRpcs })).toBeNull();
    expect(await fetchEvmRpcBatchDetailed("tron", calls, { chainRpcs })).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("does not trust custom TRON endpoint hosts or configured archive labels", async () => {
    const fetcher = network();
    const configured = buildChainRpcs();
    const tron = configured.get("tron")!;
    const chainRpcs = new Map(configured).set("custom-tron", { ...tron, chainId: "custom-tron", endpoints: [{ ...tron.endpoints[0]!, url: "https://custom.example/rpc" }] });
    expect(transferMaterialityObserverResolvesRpc("tron", configured)).toBe(false);
    expect(transferMaterialityObserverResolvesRpc("custom-tron", chainRpcs)).toBe(false);
    expect(await fetchEvmCallHexAtBlock("custom-tron", PINNED_ADDRESS, "0x18160ddd", 100, { chainRpcs })).toBeNull();
    await expect(pinnedBlockPlan({ chain: "tron", signal, ctx: { observedBlock: { chain: "tron", number: 100, timestamp: 1000 } } })).rejects.toThrow("historical-state-unsupported");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects URL-only TRON EIP-1898 reads but preserves latest and non-TRON pins", async () => {
    const fetcher = network();
    for (const url of ["https://api.trongrid.io/jsonrpc", "https://tron-mainnet.g.alchemy.com/v2/test", "https://lb.drpc.org/ogrpc?network=tron"]) {
      expect(await fetchJsonRpcHexAtUrl(url, "eth_call", [{ to: PINNED_ADDRESS }, { blockHash: HASH, requireCanonical: true }])).toBeNull();
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(await fetchEvmCallHexAtBlock("tron", PINNED_ADDRESS, "0x18160ddd", "latest", { extraRpcUrls: ["https://api.trongrid.io/jsonrpc"] })).toBe(WORD);
    expect(await fetchEvmCallHexAtBlock("ethereum", PINNED_ADDRESS, "0x18160ddd", 100, { extraRpcUrls: ["https://ethereum.example"], stateBlockHash: HASH })).toBe(WORD);
    const sent = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)) as { params: unknown[] };
    expect(sent.params[1]).toEqual({ blockHash: HASH, requireCanonical: true });
    expect(await fetchEvmRpcBatch("tron", [{ method: "eth_getBlockByNumber", params: ["0x64", false] }], { extraRpcUrls: ["https://api.trongrid.io/jsonrpc"] })).toEqual([WORD]);
  });
  it("never publishes a TRON DEX capture as pinned even with matching headers", async () => {
    let accepted = false;
    let failed = false;
    await runPinnedBlockCapture({
      chain: "tron", rpcOptions: {},
      nowSec: 1_700_000_000, maxAgeSec: 10_800,
      verifyDeployment: async () => ({ ok: true }),
      buildCalls: async () => ({ ok: true, value: 1 }),
      onResults: () => { accepted = true; }, onFailure: () => { failed = true; },
    });
    expect({ accepted, failed }).toEqual({ accepted: false, failed: true });
  });
  it("withholds constant-contract supply when a TRON observedBlock is required", async () => {
    const fetcher = network();
    expect(await fetchTronErc20TotalSupply(USDT_TRON_CONTRACT.address, signal, { observedBlock: { chain: "tron", number: 100, timestamp: 1000 } })).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("measures latest TRON supply at completion, so an old reserve clock cannot hide skew", async () => {
    const start = 1791184000;
    vi.spyOn(Date, "now").mockReturnValue((start + 301) * 1000);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ result: { result: true }, constant_result: ["01"] })));
    const coin = { ...USDT_COIN, contracts: USDT_COIN.contracts!.filter(row => row.chain === "tron") };
    const scope: IssuerNativeLiabilityScope = { basis: "issuer-native-supply", reviewedAt: "2026-10-05", evidenceRef: "test census", included: [{ chain: "tron", reader: "tron-trc20" }], excluded: [], maxReserveSupplySkewSec: 300 };
    const supply = await aggregateScopedLiabilitySupply({ coin, scope, adapterKey: "test", signal, nowSec: start, readEvmToken: async () => ({ raw: null, decimals: null }) });
    expect(supply.contributions[0]?.observedAt).toBe(start + 301);
    expect(evaluateLiabilityCoverage({ supply, reserveObservedAt: start })).toMatchObject({ supplyReadComplete: true, supplyCoverageComplete: true, ratioUnavailableReason: "reserve-supply-time-skew" });
  });
});
