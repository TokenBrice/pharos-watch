import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";

vi.mock("../../../lib/fetch-retry", () => ({ fetchTextWithRetry: vi.fn() }));

import { fetchTextWithRetry } from "../../../lib/fetch-retry";
import { buildPancakePageSkips, fetchPancakeSwapPools } from "../fetch-pancakeswap";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { buildAuthoritativeStagedPoolConfirmationIndex } from "../orchestrator-phases/authoritative";
import { acknowledgeDexSourcePagination } from "../../../lib/dex-market-primitives/source-pagination-state";

describe("fetchPancakeSwapPools", () => {
  it("refreshes the head and rotates a persisted bounded tail", () => {
    expect(buildPancakePageSkips(null)).toEqual([0, 250, 500]);
    expect(buildPancakePageSkips("1250")).toEqual([0, 1250, 1500]);
  });

  const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const textResult = async (res: Response) => ({ response: res, body: await res.text() });

  function makePool(id: string, feeTier = "100") {
    return {
      id,
      feeTier,
      totalValueLockedUSD: "125000",
      totalValueLockedToken0: "62500",
      totalValueLockedToken1: "62500",
      token0Price: "1",
      token1Price: "1",
      token0: { id: `${id}-usdc`, symbol: "USDC", decimals: "6" },
      token1: { id: `${id}-usdt`, symbol: "USDT", decimals: "6" },
    };
  }

  function mockOnePool(pool: ReturnType<typeof makePool>, ...hourDatas: [unknown?]) {
    vi.mocked(fetchTextWithRetry).mockImplementationOnce(async () => textResult(response({ data: { pools: [pool] } })))
      .mockImplementationOnce(async () => textResult(response({ data: { poolHourDatas: hourDatas.length ? hourDatas[0] : [] } })))
      .mockImplementation(async () => textResult(response({ data: { pools: [] } })));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it.each([undefined, null, {}, "invalid"])("keeps pools but leaves malformed hourly collections unobserved: %s", async (collection) => {
    mockOnePool(makePool("0xpool"), collection);
    const result = await fetchPancakeSwapPools("graph-key");
    expect(result.pools[0]?.volume24hUsd).toBeNull();
    expect(result.pools[0]).toHaveProperty("volumeWindowEndSec", null);
    expect(result.pools).toHaveLength(1);
    expect(result.warnings?.some((warning) => warning.includes("volume batch failures"))).toBe(true);
  });

  it.each([undefined, null, {}])("rejects malformed pool inventories instead of certifying empty: %s", async (collection) => {
    vi.mocked(fetchTextWithRetry).mockImplementation(async () => textResult(response({ data: { pools: collection } })));
    const result = await fetchPancakeSwapPools("graph-key");
    expect(result.ok).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.errors.every((error) => error.includes("malformed-response"))).toBe(true);
  });


  it("sums the previous 24 completed hours across a UTC boundary", async () => {
    const now = new Date("2026-04-08T13:37:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const currentHourStart = Math.floor(now.getTime() / 1000 / 3600) * 3600;
    const oldestIncludedHourStart = currentHourStart - DAY_SECONDS;

    vi.mocked(fetchTextWithRetry).mockImplementationOnce(async () => textResult(response({ data: { pools: [makePool("0xpool")] } })))
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.query).toContain("poolHourDatas");
        expect(body.query).not.toContain("poolDayDatas");
        expect(body.query).toContain(`periodStartUnix_gte: ${oldestIncludedHourStart}`);
        expect(body.query).toContain(`periodStartUnix_lt: ${currentHourStart}`);
        return textResult(response({
          data: {
            poolHourDatas: [
              { periodStartUnix: currentHourStart - HOUR_SECONDS, volumeUSD: "15000", pool: { id: "0xpool" } },
              { periodStartUnix: currentHourStart - 13 * HOUR_SECONDS, volumeUSD: "25000", pool: { id: "0xpool" } },
              { periodStartUnix: currentHourStart - HOUR_SECONDS, volumeUSD: "15000", pool: { id: "0xpool" } },
              { periodStartUnix: oldestIncludedHourStart, volumeUSD: "10000", pool: { id: "0xpool" } },
            ],
          },
        }));
      })
      .mockImplementation(async () => textResult(response({ data: { pools: [] } })));

    const result = await fetchPancakeSwapPools("graph-key");

    expect(result.ok).toBe(true);
    expect(result.pools.length).toBeGreaterThan(0);
    const pool = result.pools[0]!;
    expect(pool.source).toBe("pancakeswap");
    expect(pool.poolType).toBe("pancakeswap-v3-1bp");
    expect(pool.volume24hUsd).toBe(50000);
    expect(pool).toHaveProperty("volumeWindowEndSec", currentHourStart);
    expect(pool.feeRate).toBeCloseTo(0.0001);
  });

  it("preserves a valid zero-decimal token instead of defaulting it to 18", async () => {
    const p = makePool("0xpool"); p.token1.decimals = "0";
    mockOnePool(p);
    expect((await fetchPancakeSwapPools("graph-key")).pools[0]?.tokens[1]?.decimals).toBe(0);
  });

  it("publishes the neutral bucket and no fee rate for a malformed feeTier", async () => {
    const p = makePool("0xpool"); p.feeTier = undefined as unknown as string;
    mockOnePool(p);
    const result = await fetchPancakeSwapPools("graph-key");
    expect(result.pools[0]?.poolType).toBe("pancakeswap-v3-unknown-fee");
    expect(result.pools[0]?.feeRate).toBeNull();
  });

  it("falls back to 18 decimals for malformed Pancake token metadata", async () => {
    const p = makePool("0xpool");
    p.token0.decimals = 6 as unknown as string; p.token1.decimals = null as unknown as string;
    mockOnePool(p);
    const result = await fetchPancakeSwapPools("graph-key");
    expect(result).toMatchObject({ ok: true, degraded: false, errors: [] });
    expect(result.pools[0]?.tokens.map((t) => t.decimals)).toEqual([6, 18]);
  });

  it("maps Pancake's asymmetric token1Price to the token1-per-token0 pool ratio", async () => {
    const p = makePool("0xwon-usdt");
    p.token0 = { id: "0x5868a0bc3a64cff82e19a135e17fe18e18e03bc1", symbol: "WON", decimals: "6" };
    p.token1 = { id: "0xusdt", symbol: "USDT", decimals: "18" };
    p.token0Price = "1349.284"; p.token1Price = "0.00074113379";
    mockOnePool(p);
    const result = await fetchPancakeSwapPools("graph-key");
    expect(result.pools[0]?.price).toBeCloseTo(0.00074113379, 11);
    expect(result.pools[0]?.price).not.toBe(1349.284);
  });

  it("keeps pool coverage when the hourly volume query fails for a page", async () => {
    vi.mocked(fetchTextWithRetry).mockImplementationOnce(async () => textResult(response({ data: { pools: [makePool("0xpool", "500")] } })))
      .mockImplementationOnce(async () => { throw new Error("hourdata timeout"); })
      .mockImplementation(async () => textResult(response({ data: { pools: [] } })));
    const result = await fetchPancakeSwapPools("graph-key");
    expect(result).toMatchObject({ ok: true, degraded: false, errors: [] });
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0]?.volume24hUsd).toBeNull();
  });

  it("batches hourly lookups to stay under the subgraph row cap and sums per-pool rows", async () => {
    const windowEndSec = Date.parse("2026-04-08T13:00:00Z") / 1000;
    vi.useFakeTimers();
    vi.setSystemTime(windowEndSec * 1000);
    const pagePools = Array.from({ length: 41 }, (_, index) => makePool(`0xpool${index}`));

    vi.mocked(fetchTextWithRetry)
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.query).toContain("first: 250");
        return textResult(response({ data: { pools: pagePools } }));
      })
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.query).toContain("poolHourDatas");
        expect(body.query).toContain("\"0xpool0\"");
        expect(body.query).toContain("\"0xpool39\"");
        expect(body.query).not.toContain("\"0xpool40\"");
        return textResult(response({
          data: {
            poolHourDatas: [
              { periodStartUnix: windowEndSec - HOUR_SECONDS, volumeUSD: "1000", pool: { id: "0xpool0" } },
              { periodStartUnix: windowEndSec - 2 * HOUR_SECONDS, volumeUSD: "500", pool: { id: "0xpool0" } },
              { periodStartUnix: windowEndSec, volumeUSD: "1000", pool: { id: "0xpool1" } },
            ],
          },
        }));
      })
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.query).toContain("\"0xpool40\"");
        return textResult(response({ data: { poolHourDatas: [{ periodStartUnix: windowEndSec - HOUR_SECONDS, volumeUSD: "2000", pool: { id: "0xpool40" } }] } }));
      })
      .mockImplementation(async () => textResult(response({ data: { pools: [] } })));

    const result = await fetchPancakeSwapPools("graph-key");

    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.pools).toHaveLength(41);
    expect(result.pools[0]?.volume24hUsd).toBe(1500);
    expect(result.pools[1]).toMatchObject({ volume24hUsd: null, volumeWindowEndSec: null });
    expect(result.pools[2]).toMatchObject({ volume24hUsd: 0, volumeWindowEndSec: windowEndSec });
    expect(result.pools[40]?.volume24hUsd).toBe(2000);
  });

  it("surfaces non-json 200 responses as degraded diagnostics instead of throwing a raw parse error", async () => {
    vi.mocked(fetchTextWithRetry).mockImplementationOnce(async () => textResult(new Response("GET,HEAD", { status: 200, headers: { "content-type": "text/plain" } })))
      .mockImplementation(async () => textResult(response({ data: { pools: [] } })));

    const result = await fetchPancakeSwapPools("graph-key");

    // The first chain (Ethereum) failed, while the remaining chain head completed as valid-empty.
    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.errors[0]).toContain("invalid-json");
    expect(result.errors[0]).toContain("GET,HEAD");
  });

  it("defers cursor writes until acknowledgement and reports storage failure there", async () => {
    vi.mocked(fetchTextWithRetry).mockImplementation(async () => textResult(response({ data: { pools: [] } })));
    const run = vi.fn(async () => { throw new Error("pagination state write failed"); });
    const db = makeNoopD1({ prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first: vi.fn(async () => null), run })) })) });

    const result = await fetchPancakeSwapPools("graph-key", undefined, db);

    expect(result).toMatchObject({ ok: true, degraded: false });
    expect(run).not.toHaveBeenCalled();
    expect(await acknowledgeDexSourcePagination(db, result.pendingPaginationUpdates ?? [])).toEqual({
      attempts: 2,
      written: 0,
      failures: [{ sourceKey: "pancakeswap-v3:ethereum", errorClass: "write-failed" }, { sourceKey: "pancakeswap-v3:base", errorClass: "write-failed" }],
    });
  });

  it.each([
    ["a multi-page Base tail", "ethereum", (one: unknown[], full: unknown[]) => [one, full, one]],
    ["an empty Ethereum page", "base", (one: unknown[]) => [[], one]],
    ["a malformed Ethereum id", "base", (one: unknown[]) => [[makePool("0xbad")], one]],
  ] as const)("keeps %s out of the final census index", async (_label, chain, pagesOf) => {
    const id = (i: number) => `0x${i.toString(16).padStart(40, "a")}`;
    const pages: unknown[][] = pagesOf([makePool(id(1))], Array.from({ length: 250 }, (_, i) => makePool(id(i + 2))));
    vi.mocked(fetchTextWithRetry).mockImplementation(async (_u, init) => textResult(response({ data: String(init?.body).includes("poolHourDatas") ? { poolHourDatas: [] } : { pools: pages.shift() ?? [] } })));
    const result = await fetchPancakeSwapPools("graph-key"), census = result.physicalPoolCensus!;
    const index = buildAuthoritativeStagedPoolConfirmationIndex([{ name: "PancakeSwap", circuitKey: "pancakeswap", normalizedProtocol: "pancakeswap",
      supportedChains: ["ethereum", "base"], censusScope: "exhaustive", authoritativeExactPoolKeys: new Set(census.exactPoolKeys), result }]);
    expect(index.enforcedChainsByProtocol.get("pancakeswap")).toEqual(new Set([chain]));
    expect(index.confirmedExactKeysByProtocol.get("pancakeswap")).toContain(`${chain}:${id(1)}`);
  });
});
