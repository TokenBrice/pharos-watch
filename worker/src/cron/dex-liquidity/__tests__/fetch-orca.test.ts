import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { fetchOrcaPools } from "../fetch-orca";
import { acknowledgeDexSourcePagination } from "../../../lib/dex-market-primitives/source-pagination-state";
import { convertToGtNewPools, normalizeDexApiPoolsForMerge } from "../../../lib/dex-api-pool-shaping";

const fixtures = createLatestSchemaFixtureTracker();

function orcaPool(decimalsA: number, decimalsB: number, balanceA = "1000000", address = "PoolCase") {
  return {
    address, price: "1", tvlUsdc: "100000", feeRate: 100,
    tokenA: { address: "MintA", symbol: "USDC", decimals: decimalsA },
    tokenB: { address: "MintB", symbol: "USDT", decimals: decimalsB },
    tokenBalanceA: balanceA, tokenBalanceB: "1000000", stats: { "24h": { volume: "0" } },
  };
}

describe("fetchOrcaPools", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fixtures.closeAll();
  });

  it.each([[6, 6.5], [6.5, 6], [-1, 6], [6, 256]])(
    "retains identity and TVL but withholds invalid-decimal balances (%s, %s)",
    async (decimalsA, decimalsB) => {
      mockFetch([{ match: "api.orca.so/v2/solana/pools", body: { data: [orcaPool(decimalsA, decimalsB)] } }], { requireMatch: true });
      const result = await fetchOrcaPools();
      expect(result.pools).toHaveLength(1);
      expect(result.pools[0]).toMatchObject({ poolAddress: "PoolCase", tvlUsd: 100000, balances: null, balancesNormalized: false, tokens: [{ decimals: decimalsA }, { decimals: decimalsB }] });
      expect(result.warnings).toContain("pool PoolCase: invalid-token-decimals; balances unavailable");
      const normalized = normalizeDexApiPoolsForMerge(result.pools);
      expect(normalized.skippedInvalidUnitCount).toBe(0);
      const shaped = convertToGtNewPools(normalized.pools, new Map([["solana:MintA", "usdc-circle"]]), new Map()).get("usdc-circle")![0]!;
      expect(shaped.tvlUsd).toBe(100000);
      expect(shaped.measurement?.balanceMeasured).toBe(false);
      expect(shaped.balanceRatio).toBeUndefined();
      expect(shaped.balanceDetails).toBeUndefined();
      expect(shaped.ammExecutionModel).toBeUndefined();
    },
  );

  it.each([[0, 6, "0", [0, 1]], [6, 6, "1000000", [1, 1]], [255, 255, "1000000", [1e-249, 1e-249]]] as const)("admits integer decimal boundaries and genuine zero (%s, %s)", async (a, b, rawA, balances) => {
    mockFetch([{ match: "api.orca.so/v2/solana/pools", body: { data: [orcaPool(a, b, rawA)] } }], { requireMatch: true });
    const result = await fetchOrcaPools();
    expect(result.pools[0]).toMatchObject({ tvlUsd: 100000, balancesNormalized: true, volume24hUsd: 0 });
    expect(result.pools[0]!.balances).toHaveLength(2);
    for (let index = 0; index < balances.length; index++) {
      const expected = balances[index]!;
      const actual = result.pools[0]!.balances![index]!;
      if (expected === 0) expect(actual).toBe(0);
      else expect(actual / expected).toBeCloseTo(1, 12);
    }
    expect(result.warnings).toEqual([]);
  });

  it("parses optional stats['7d'].volume into volume7dUsd and shapes it through pool contribution", async () => {
    const with7d = {
      ...orcaPool(6, 6, "1000000", "Pool7d"),
      stats: { "24h": { volume: "12500.5" }, "7d": { volume: "98765.25" } },
    };
    const withZero7d = {
      ...orcaPool(6, 6, "1000000", "Pool7dZero"),
      stats: { "24h": { volume: "0" }, "7d": { volume: "0" } },
    };
    const withBad7d = {
      ...orcaPool(6, 6, "1000000", "Pool7dBad"),
      stats: { "24h": { volume: "50" }, "7d": { volume: "not-a-number" } },
    };
    mockFetch([{ match: "api.orca.so/v2/solana/pools", body: { data: [with7d, withZero7d, withBad7d] } }], { requireMatch: true });
    const result = await fetchOrcaPools();
    expect(result.pools.map((p) => [p.poolAddress, p.volume24hUsd, p.volume7dUsd])).toEqual([
      ["Pool7d", 12500.5, 98765.25],
      ["Pool7dZero", 0, 0],
      ["Pool7dBad", 50, null],
    ]);
    const shaped = convertToGtNewPools(result.pools, new Map([["solana:MintA", "usdc-circle"]]), new Map()).get("usdc-circle")!;
    expect(shaped.map((p) => [p.address, p.volume7dUsd ?? null])).toEqual([
      ["Pool7d", 98765.25],
      ["Pool7dZero", 0],
      ["Pool7dBad", null],
    ]);
  });

  it("resets cursor on completion across shifted heads and keeps >4-page inventories bounded", async () => {
    const { db } = fixtures.open();
    const pg = (id: string, next: string | null) => ({ body: { data: [orcaPool(6, 6, "1000000", id)], meta: { cursor: { next } } } });
    for (const [tag, head] of [["r1", "head-1"], ["r2", "head-2-shifted"]] as const) {
      mockFetch([{ match: "api.orca.so/v2/solana/pools", outcomes: [pg(`${tag}a`, head), pg(`${tag}b`, `${tag}m`), pg(`${tag}c`, null)] }], { requireMatch: true });
      const res = await fetchOrcaPools(undefined, db);
      expect(res).toMatchObject({ censusScope: "exhaustive", pagination: { state: "complete", cycleCompleted: true, cursor: null, pagesFetched: 3 } });
      await acknowledgeDexSourcePagination(db, res.pendingPaginationUpdates ?? []);
    }
    mockFetch([{ match: "api.orca.so/v2/solana/pools", outcomes: [pg("p1", "c1"), pg("p2", "c2"), pg("p3", "c3"), pg("p4", "c4")] }], { requireMatch: true });
    expect(await fetchOrcaPools(undefined, db)).toMatchObject({ censusScope: "bounded-sample", pagination: { state: "partial", cycleCompleted: false, cursor: "c4", pagesFetched: 4 } });
  });
});
