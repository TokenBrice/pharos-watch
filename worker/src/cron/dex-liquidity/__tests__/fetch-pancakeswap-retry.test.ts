import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPancakeSwapPools } from "../fetch-pancakeswap";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { acknowledgeDexSourcePagination } from "../../../lib/dex-market-primitives/source-pagination-state";

const ETHEREUM_SUBGRAPH_ID = "CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS";
const BASE_SUBGRAPH_ID = "BHWNsedAHtmTCzXxCCDfhPmm6iN9rxUhoRHdHKyujic3";
const STORED_CURSOR = "250";

interface RecordedPaginationWrite {
  sourceKey: string;
  cursor: string | null;
  completed: boolean;
  pagesFetched: number;
  diagnostics: string[];
}

function makePaginationWriteD1(writes: RecordedPaginationWrite[]) {
  return makeNoopD1({
    prepare: (query: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () =>
          query.includes("dex_source_pagination_state")
            ? {
                cursor: STORED_CURSOR,
                cycle_started_at: null,
                updated_at: null,
                completed_at: null,
                pages_fetched: 0,
              }
            : null,
        run: async () => {
          writes.push({
            sourceKey: String(args[0]),
            cursor: args[1] == null ? null : String(args[1]),
            completed: args[4] != null,
            pagesFetched: Number(args[5] ?? 0),
            diagnostics: JSON.parse(String(args[6] ?? "[]")) as string[],
          });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    }),
  });
}

function poolsResponse(pools: unknown[]): Response {
  return new Response(JSON.stringify({ data: { pools } }), { status: 200 });
}

function hourDataResponse(): Response {
  return new Response(JSON.stringify({ data: { poolHourDatas: [] } }), { status: 200 });
}

function hangUntilAbort(init: RequestInit | undefined): Promise<Response> {
  const signal = init?.signal;
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) {
      reject(new Error("fetch was called without an abort signal"));
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
  });
}

function makePool(id: string) {
  return {
    id,
    feeTier: "100",
    totalValueLockedUSD: "125000",
    totalValueLockedToken0: "62500",
    totalValueLockedToken1: "62500",
    token0Price: "1",
    token1Price: "1",
    token0: { id: `${id}-usdc`, symbol: "USDC", decimals: "6" },
    token1: { id: `${id}-usdt`, symbol: "USDT", decimals: "6" },
  };
}

describe("fetchPancakeSwapPools per-attempt retries and chain progress", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retries one timed-out attempt and still returns that chain's pools", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-10T12:00:00Z"));
    let ethHeadAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (String(init?.body).includes("poolHourDatas")) return hourDataResponse();
      const isEth = url.includes(ETHEREUM_SUBGRAPH_ID);
      if (isEth) {
        ethHeadAttempts += 1;
        if (ethHeadAttempts === 1) return await hangUntilAbort(init);
      }
      return poolsResponse(isEth ? [makePool("0xeth-pool")] : []);
    }));

    const writes: RecordedPaginationWrite[] = [];
    const db = makePaginationWriteD1(writes);
    const pending = fetchPancakeSwapPools("graph-key", undefined, db);
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    expect(writes).toEqual([]);
    await acknowledgeDexSourcePagination(db, result.pendingPaginationUpdates ?? []);

    // A pre-armed outer abort used to rethrow after attempt 1, so the retry never
    // ran and the chain reported no pools at all.
    expect(ethHeadAttempts).toBe(2);
    expect(result.errors).toEqual([]);
    expect(result.degraded).toBe(false);
    expect(result.pools.map((pool) => pool.chain)).toEqual(["ethereum"]);
    expect(writes.map((write) => write.sourceKey)).toEqual([
      "pancakeswap-v3:ethereum",
      "pancakeswap-v3:base",
    ]);
  });

  it("keeps healthy chains and leaves a failed head cursor untouched", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-10T12:00:00Z"));
    let ethHeadAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (String(init?.body).includes("poolHourDatas")) return hourDataResponse();
      if (url.includes(ETHEREUM_SUBGRAPH_ID)) {
        ethHeadAttempts += 1;
        return await hangUntilAbort(init);
      }
      if (url.includes(BASE_SUBGRAPH_ID)) return poolsResponse([makePool("0xbase-pool")]);
      return poolsResponse([]);
    }));

    const writes: RecordedPaginationWrite[] = [];
    const db = makePaginationWriteD1(writes);
    const pending = fetchPancakeSwapPools("graph-key", undefined, db);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;
    expect(writes).toEqual([]);
    await acknowledgeDexSourcePagination(db, result.pendingPaginationUpdates ?? []);

    expect(ethHeadAttempts).toBe(3);
    expect(result.pools.map((pool) => pool.chain)).toEqual(["base"]);
    expect(result.degraded).toBe(true);
    expect(result.degradedChains).toEqual(["ethereum"]);
    expect(result.errors.join(" ")).toContain("ethereum:");
    expect(result.errors.join(" ")).toContain("timed out");

    // A head failure cannot acknowledge any progress; only Base becomes durable.
    expect(writes.map((write) => write.sourceKey)).toEqual(["pancakeswap-v3:base"]);
    expect(writes[0]).toMatchObject({ cursor: "250", completed: true, pagesFetched: 1 });
  });
  it("retries a failed tail page instead of skipping its inventory", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.body).includes("poolHourDatas")) return hourDataResponse();
      if (!String(input).includes(ETHEREUM_SUBGRAPH_ID)) return poolsResponse([]);
      if (String(init?.body).includes("skip: 0")) return poolsResponse(Array.from({ length: 250 }, (_, i) => makePool(`pool-${i}`)));
      throw new Error("tail unavailable");
    }));
    const writes: RecordedPaginationWrite[] = [];
    const db = makePaginationWriteD1(writes);
    const pending = fetchPancakeSwapPools("graph-key", undefined, db);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;
    expect(writes).toEqual([]);
    await acknowledgeDexSourcePagination(db, result.pendingPaginationUpdates ?? []);
    expect(writes[0]).toMatchObject({ cursor: "250", completed: false, pagesFetched: 1 });
  });

});
