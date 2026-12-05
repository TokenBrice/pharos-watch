import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchUniswapV4Data,
  fetchUniV3Data,
} from "../subgraph-source-families";
import {
  UNISWAP_V4_EXACT_BISECT_MAX_REQUESTS,
  UNISWAP_V4_SUBGRAPHS,
  UNISWAP_V4_SOURCE_PROVENANCE,
  buildUniswapV4PoolQuery,
  buildUniswapV4ExactPoolQuery,
  UNIV3_BASE_POOL_MAX_PAGES,
  UNIV3_POOL_MAX_PAGES,
  UNIV3_POOL_PAGE_SIZE,
  UNIV3_SUBGRAPHS,
  buildUniV3MessariPoolQuery,
  buildUniV3PoolQuery,
} from "../constants";
import {
  buildUniswapV4ExecutionCandidateKey,
  buildUniV3ExecutionCandidateKey,
} from "../../measured-execution/inventory";
import { mockFetch, type MockRoute } from "@shared/test-utils/mock-fetch";
import { computeUniswapV4PoolId, UNISWAP_V4_HOOK_FREE_ADDRESS } from "../../measured-execution/uniswap-v4";

function graphResponse(respond: Extract<MockRoute, { respond: unknown }>["respond"]) {
  return { match: "gateway.thegraph.com/api/graph-key/subgraphs/id/", respond };
}

function uniV3Pool(id: string, token0: string, token1: string) {
  return {
    id, token0: { id: token0, symbol: "USDC", decimals: "6" }, token1: { id: token1, symbol: "USDT", decimals: "18" },
    feeTier: "3000", totalValueLockedUSD: "1000000", volumeUSD: "500000", token0Price: "1", token1Price: "1",
    totalValueLockedToken0: "500000", totalValueLockedToken1: "500000",
  };
}

// Captured at Graph block 26088668 on 2026-09-30; Initialize block 24974199:
// https://etherscan.io/tx/0xdbfd03418344a5db0e0910874e6b15da64bd8edff032253e20de67e709918d7c
const THUSD_POOL = {
  id: "0xb30bf32e26a35328286df33c17dd01e1051b5e3a0ec55a4a211e6957594b5a0d",
  token0: { id: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: "6" },
  token1: { id: "0xa3fe5c7596024e6811e14f029937d5bd8ae485b3", symbol: "thUSD", decimals: "6" },
  feeTier: "100", tickSpacing: "1", hooks: UNISWAP_V4_HOOK_FREE_ADDRESS,
  liquidity: "1215742317323", totalValueLockedUSD: "-222031.942086",
  token0Price: "0.9988856322499521", token1Price: "1.0011156109509132",
};

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

describe("subgraph source families", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it.each([null, { pools: [] }])(
    "reports malformed broad inventories through family telemetry: %j", async (data) => {
      mockFetch([{ match: "gateway.thegraph.com", body: {
        data: data == null ? null : { ...data, liquidityPools: "pools" in data ? data.pools : undefined },
      } }], { requireMatch: true });
      const result = await fetchUniV3Data("graph-key", new Map(), new Map());
      const healthy = data != null && "pools" in data && Array.isArray(data.pools);
      if (healthy) {
        expect(result.failedChains).toEqual([]);
      } else {
        expect(result.failedChains.length).toBeGreaterThan(0);
        expect(Object.values(result.failedChainReasons).every((reason) => reason === "malformed-response")).toBe(true);
      }
    },
  );


  it("returns empty Uni V3 lookups when Graph API key is missing", async () => {
    const result = await fetchUniV3Data(null, new Map(), new Map());

    expect(result.uniV3PoolFees.size).toBe(0);
    expect(result.uniV3SymbolFees.size).toBe(0);
    expect(result.uniV3PriceObs.size).toBe(0);
  });

  it("maps the Ethereum fork's immutable Int fee and tick spacing in broad and exact reads", async () => {
    expect(buildUniswapV4PoolQuery(1000, "ethereum")).toContain("feeTier: fee");
    expect(buildUniswapV4ExactPoolQuery([THUSD_POOL.id], "ethereum")).toContain("feeTier: fee");
    expect(buildUniswapV4PoolQuery(0, "base")).not.toContain("feeTier: fee");
    expect(buildUniswapV4ExactPoolQuery([THUSD_POOL.id], "base")).not.toContain("feeTier: fee");
    const infos = vi.spyOn(console, "info");
    mockFetch([graphResponse(async (request) => {
        const ethereum = request.url.endsWith(UNISWAP_V4_SOURCE_PROVENANCE.ethereum.subgraphId);
        const { query } = await request.json() as { query: string };
        if (ethereum) expect(query).toContain("feeTier: fee");
        if (ethereum && !query.includes("id_in")) {
          expect(query).toContain('token0_: { id_gte: "0x0000000000000000000000000000000000000000" }');
          expect(query).toContain('token1_: { id_gte: "0x0000000000000000000000000000000000000000" }');
        } else {
          expect(query).not.toContain("token0_");
          expect(query).not.toContain("token1_");
        }
        return { body: { data: { pools: ethereum ? [{
          ...THUSD_POOL, feeTier: 100, tickSpacing: 1, totalValueLockedUSD: "100000",
        }] : [] } } };
      })], { requireMatch: true });
    const broad = await fetchUniswapV4Data("graph-key", new Map());
    const exact = await fetchUniswapV4Data("graph-key", new Map([["ethereum", [THUSD_POOL.id]]]));
    for (const result of [broad, exact]) {
      expect(result.failedChains).toEqual([]);
      expect([...result.uniswapV4ExecutionCandidates.values()].flat()).toEqual([
        expect.objectContaining({ poolId: THUSD_POOL.id, feePips: 100, tickSpacing: 1 }),
      ]);
    }
    const provenance = infos.mock.calls.map(([message]) => JSON.parse(String(message)))
      .find((event) => event.event === "uniswap-v4-subgraph-source");
    expect(provenance?.metadata).toMatchObject(UNISWAP_V4_SOURCE_PROVENANCE.ethereum);
    expect(provenance?.metadata.repository).toBe("doryoku/copypools-subgraph");
  });

  it("uses the reviewed native-schema Arbitrum source without weakening exact PoolKey verification", async () => {
    // Captured Graph block 515322340; Initialize block 331196680 independently
    // confirms fee 8, tick spacing 1, ordered USDC/USDT and the zero hook.
    const pool = {
      id: "0xab05003a63d2f34ac7eec4670bca3319f0e3d2f62af5c2b9cbd69d03fd804fd2",
      token0: { id: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", symbol: "USDC", decimals: "6" },
      token1: { id: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", symbol: "USDT", decimals: "6" },
      feeTier: "8", tickSpacing: "1", hooks: UNISWAP_V4_HOOK_FREE_ADDRESS,
      liquidity: "1788596712129290", totalValueLockedUSD: "454125.536771",
      token0Price: "0.9988602471074316", token1Price: "1.001141053411495",
    };
    const changedId = computeUniswapV4PoolId({
      currency0: pool.token0.id as `0x${string}`,
      currency1: pool.token1.id as `0x${string}`,
      feePips: 9, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    });
    const source = UNISWAP_V4_SOURCE_PROVENANCE.arbitrum;
    expect(UNISWAP_V4_SUBGRAPHS.arbitrum).toBe(source.subgraphId);
    expect(buildUniswapV4PoolQuery(0, "arbitrum")).not.toContain("feeTier: fee");
    expect(buildUniswapV4ExactPoolQuery([pool.id], "arbitrum")).not.toContain("feeTier: fee");
    const infos = vi.spyOn(console, "info");
    mockFetch([graphResponse(async (request) => {
        const arbitrum = request.url.endsWith(source.subgraphId);
        const { query } = await request.json() as { query: string };
        if (arbitrum) expect(query).not.toContain("feeTier: fee");
        return { body: { data: { pools: arbitrum ? [
          pool, { ...pool, id: changedId },
        ] : [] } } };
      })], { requireMatch: true });
    const result = await fetchUniswapV4Data("graph-key", new Map([["arbitrum", [pool.id, changedId]]]));
    expect(result.failedChains).toEqual([]);
    expect([...result.uniswapV4ExecutionCandidates.values()].flat()).toEqual([
      expect.objectContaining({ chain: "arbitrum", poolId: pool.id, feePips: 8, tickSpacing: 1 }),
    ]);
    const provenance = infos.mock.calls.map(([message]) => JSON.parse(String(message)))
      .find((event) => event.event === "uniswap-v4-subgraph-source" && event.metadata.chain === "arbitrum");
    expect(provenance?.metadata).toMatchObject({
      ...source, chain: "arbitrum", broadScanFailed: false,
    });
  });

  it.each([100.5, Number.MAX_SAFE_INTEGER + 1])("rejects a non-integer Ethereum fee scalar %s", async (feeTier) => {
    mockFetch([{
      match: "gateway.thegraph.com/api/graph-key/subgraphs/id/",
      body: { data: { pools: [{ ...THUSD_POOL, feeTier, tickSpacing: 1 }] } },
    }], { requireMatch: true });
    const result = await fetchUniswapV4Data("graph-key", new Map([["ethereum", [THUSD_POOL.id]]]));
    expect(result.uniswapV4ExecutionCandidates.size).toBe(0);
  });

  it("retains raw negative exact identity while rejecting missing, malformed, changed and conflicting rows", async () => {
    const poolWithFee = (fee: number) => ({
      ...THUSD_POOL, feeTier: String(fee),
      id: computeUniswapV4PoolId({
        currency0: THUSD_POOL.token0.id as `0x${string}`,
        currency1: THUSD_POOL.token1.id as `0x${string}`,
        feePips: fee, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
      }),
    });
    const malformed = poolWithFee(200);
    const changed = poolWithFee(300);
    const conflicting = poolWithFee(400);
    const missing = poolWithFee(500);
    mockFetch([graphResponse(async (request) => {
        const body = await request.json() as { query: string };
        const query = body.query;
        return { body: { data: { pools: query.includes("id_in") ? [
          THUSD_POOL,
          { ...malformed, token0: { ...malformed.token0, decimals: "NaN" } },
          { ...changed, token1: { ...changed.token1, id: "0x0000000000000000000000000000000000000001" } },
          conflicting, { ...conflicting, liquidity: "2" },
        ] : [] } } };
      })], { requireMatch: true });
    const result = await fetchUniswapV4Data("graph-key", new Map([["ethereum",
      [THUSD_POOL.id, malformed.id, changed.id, conflicting.id, missing.id]]]));
    const candidates = [...result.uniswapV4ExecutionCandidates.values()].flat();
    expect(candidates).toEqual([expect.objectContaining({
      poolId: THUSD_POOL.id, tvlUsd: -222031.942086, activeLiquidity: "1215742317323",
    })]);
    expect(result.failedChains).toEqual([]);
    // Absent and invalid answers are current evidence a snapshot must not override.
    expect(result.exactAnsweredPoolIdsByChain.get("ethereum")).toEqual(
      new Set([THUSD_POOL.id, malformed.id, changed.id, conflicting.id, missing.id]),
    );
  });

  it.each(["ethereum", "polygon"])("consumes each %s exact response before requesting the next bounded batch", async (chain) => {
    const rows = Array.from({ length: 101 }, (_, index) => {
      const feePips = index + 100;
      return { ...THUSD_POOL, feeTier: String(feePips),
        id: computeUniswapV4PoolId({
          currency0: THUSD_POOL.token0.id as `0x${string}`,
          currency1: THUSD_POOL.token1.id as `0x${string}`,
          feePips, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
        }) };
    });
    const bodyStarted = createDeferred<void>();
    const releaseBody = createDeferred<void>();
    const batches: number[] = [];
    let firstBodyConsumed = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const query = (JSON.parse(init.body as string) as { query: string }).query;
      const match = query.match(/id_in: (\[[^\]]+\])/);
      const aliases = [...query.matchAll(/pool\d+: pool\(id: "(0x[a-f0-9]{64})"\)/g)];
      if (!match && aliases.length === 0) return new Response(JSON.stringify({ data: { pools: [] } }));
      const ids = match ? JSON.parse(match[1]!) as string[] : aliases.map((alias) => alias[1]!);
      if (chain === "polygon") {
        expect(query).not.toContain("id_in");
        expect(query).toContain("_meta { block { number hash } }");
        expect(aliases.length).toBeLessThanOrEqual(100);
      }
      batches.push(ids.length);
      if (batches.length > 1) expect(firstBodyConsumed).toBe(true);
      const data = chain === "polygon"
        ? Object.fromEntries(ids.map((id, index) => [`pool${index}`, rows.find((row) => row.id === id)]))
        : { pools: rows.filter((row) => ids.includes(row.id)) };
      const payload = JSON.stringify({ data });
      return new Response(new ReadableStream({
        async start(controller) {
          if (batches.length === 1) {
            bodyStarted.resolve(undefined);
            await releaseBody.promise;
            firstBodyConsumed = true;
          }
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      }));
    }));
    const pending = fetchUniswapV4Data("graph-key", new Map([[chain, rows.map((row) => row.id)]]));
    void pending.then(
      () => bodyStarted.reject(new Error("Exact body did not start")),
      (error: unknown) => bodyStarted.reject(error),
    );
    try {
      await bodyStarted.promise;
      expect(batches).toEqual([100]);
    } finally {
      releaseBody.resolve(undefined);
    }
    const result = await pending;
    expect(batches).toEqual([100, 1]);
    expect([...result.uniswapV4ExecutionCandidates.values()].flat().map((candidate) => candidate.poolId))
      .toEqual(rows.map((row) => row.id));
  });

  it.each([
    { name: "explicit null", aliases: { pool0: null }, failed: false, candidates: 0 },
    { name: "valid pool", aliases: { pool0: THUSD_POOL }, failed: false, candidates: 1 },
    { name: "omitted alias", aliases: {}, failed: true, candidates: 0 },
    { name: "malformed alias", aliases: { pool0: "unavailable" }, failed: true, candidates: 0 },
    { name: "wrong identity", aliases: { pool0: { ...THUSD_POOL, id: `0x${"a".repeat(64)}` } }, failed: true, candidates: 0 },
  ])("distinguishes Polygon exact $name from a failed read", async ({ aliases, failed, candidates }) => {
    mockFetch([graphResponse(async (request) => {
        const { query } = await request.json() as { query: string };
        return { body: { data: query.includes("pool0: pool(") ? aliases : { pools: [] } } };
      })], { requireMatch: true });
    const result = await fetchUniswapV4Data("graph-key", new Map([["polygon", [THUSD_POOL.id]]]));
    expect(result.failedChains).toEqual(failed ? ["polygon"] : []);
    if (failed) expect(result.failedChainReasons.polygon).toBe("malformed-response");
    expect([...result.uniswapV4ExecutionCandidates.values()].flat()).toHaveLength(candidates);
  });

  it("rejects Polygon aliased GraphQL failures instead of treating null as verified absence", async () => {
    mockFetch([graphResponse(async (request) => {
        const { query } = await request.json() as { query: string };
        return { body: query.includes("pool0: pool(")
          ? { data: { pool0: null }, errors: [{ message: "Exact lookup unavailable" }] }
          : { data: { pools: [] } } };
      })], { requireMatch: true });
    const result = await fetchUniswapV4Data("graph-key", new Map([["polygon", [THUSD_POOL.id]]]));
    expect(result.failedChains).toEqual(["polygon"]);
    expect(result.failedChainReasons.polygon).toBe("graphql");
    expect(result.uniswapV4ExecutionCandidates.size).toBe(0);
  });

  it("names a failed exact identity source without accepting a broad copy", async () => {
    const warnings = vi.spyOn(console, "warn");
    mockFetch([graphResponse(async (request) => {
        const body = await request.json() as { query: string };
        return body.query.includes("id_in")
          ? { body: { errors: [{ message: "Exact lookup unavailable" }] } }
          : { body: { data: { pools: [{ ...THUSD_POOL, totalValueLockedUSD: "5561855" }] } } };
      })], { requireMatch: true });
    const result = await fetchUniswapV4Data("graph-key", new Map([["ethereum", [THUSD_POOL.id]]]));
    expect(result.failedChains).toEqual(["ethereum"]);
    expect(result.failedChainReasons.ethereum).toBe("graphql");
    const diagnostic = warnings.mock.calls.map(([message]) => JSON.parse(String(message)))
      .find((event) => event.event === "uniswap-v4-exact-source-failed");
    expect(diagnostic?.metadata).toEqual({
      chain: "ethereum", failureReason: "graphql", timedOut: false,
      batchOffset: 0, batchSize: 1, requestedPoolCount: 1,
    });
    expect(result.chainFailures).toEqual([{ chain: "ethereum", phase: "exact", reason: "graphql", timedOut: false }]);
    expect(result.exactAnsweredPoolIdsByChain.get("ethereum")).toEqual(new Set());
    expect([...result.uniswapV4ExecutionCandidates.values()].flat()
      .some((candidate) => candidate.chain === "ethereum" && candidate.poolId === THUSD_POOL.id)).toBe(false);
  });

  it("logs a safe exact timeout diagnostic without exposing the authenticated URL", async () => {
    const warnings = vi.spyOn(console, "warn");
    const createTimeout = AbortSignal.timeout.bind(AbortSignal);
    let timeoutCount = 0;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) =>
      ++timeoutCount > Object.keys(UNISWAP_V4_SUBGRAPHS).length
        ? AbortSignal.abort(new DOMException("Exact lookup timed out", "TimeoutError"))
        : createTimeout(milliseconds));
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const query = (JSON.parse(init.body as string) as { query: string }).query;
      expect(query).not.toContain("id_in");
      return new Response(JSON.stringify({ data: { pools: [] } }));
    }));
    const result = await fetchUniswapV4Data("private-key", new Map([["ethereum", [THUSD_POOL.id]]]));
    expect(result.failedChains).toEqual(["ethereum"]);
    const diagnostics = warnings.mock.calls.map(([message]) => JSON.parse(String(message)))
      .filter((event) => event.event === "uniswap-v4-exact-source-failed");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].metadata).toMatchObject({ chain: "ethereum", failureReason: "http", timedOut: true });
    expect(result.chainFailures).toEqual([{ chain: "ethereum", phase: "exact", reason: "http", timedOut: true }]);
    expect(JSON.stringify(diagnostics)).not.toContain("private-key");
    expect(JSON.stringify(diagnostics)).not.toContain("https://");
  });

  describe("exact batch bisection", () => {
    const ids = Array.from({ length: 100 }, (_, index) => `0x${(index + 1).toString(16).padStart(64, "0")}`);
    function mockExact(isBad: (query: string) => boolean) {
      const exactQueries: string[] = [];
      mockFetch([graphResponse(async (request) => {
          const { query } = await request.json() as { query: string };
          if (!query.includes("id_in")) return { body: { data: { pools: [] } } };
          exactQueries.push(query);
          return isBad(query)
            ? { body: { data: null, errors: [{ message: "Null value resolved for non-null field `token1`" }] } }
            : { body: { data: { pools: [] } } };
        })], { requireMatch: true });
      return exactQueries;
    }

    it("isolates one bad pool in a batch of 100 and answers the other 99", async () => {
      const bad = ids[37]!;
      const exactQueries = mockExact((query) => query.includes(bad));
      const result = await fetchUniswapV4Data("graph-key", new Map([["ethereum", ids]]));
      expect(result.failedChains).toEqual([]);
      const answered = result.exactAnsweredPoolIdsByChain.get("ethereum")!;
      expect(answered.size).toBe(99);
      expect(answered.has(bad)).toBe(false);
      expect(result.chainFailures).toEqual([{
        chain: "ethereum", phase: "exact", reason: "graphql", timedOut: false,
        isolatedPoolIdCount: 1, isolatedPoolIds: [bad],
      }]);
      // One full batch plus two requests per halving, depth at most log2(100).
      expect(exactQueries.length).toBeLessThanOrEqual(1 + 2 * Math.ceil(Math.log2(100)));
    });

    it("stops at the per-run request cap and fails the chain", async () => {
      const bad = new Set(ids.filter((_, index) => index % 10 === 0));
      const exactQueries = mockExact((query) => [...bad].some((id) => query.includes(id)));
      const result = await fetchUniswapV4Data("graph-key", new Map([["ethereum", ids]]));
      expect(exactQueries).toHaveLength(1 + UNISWAP_V4_EXACT_BISECT_MAX_REQUESTS);
      expect(result.failedChains).toEqual(["ethereum"]);
      expect(result.chainFailures).toEqual([{ chain: "ethereum", phase: "exact", reason: "graphql", timedOut: false }]);
      for (const id of bad) expect(result.exactAnsweredPoolIdsByChain.get("ethereum")!.has(id)).toBe(false);
    });

    it("fails the chain without excluding pools when every part errors", async () => {
      mockExact(() => true);
      const result = await fetchUniswapV4Data("graph-key", new Map([["ethereum", ids]]));
      expect(result.failedChains).toEqual(["ethereum"]);
      expect(result.chainFailures.some((failure) => failure.isolatedPoolIdCount != null)).toBe(false);
      expect(result.exactAnsweredPoolIdsByChain.get("ethereum")!.size).toBe(0);
    });

    it("does not bisect a timed-out batch", async () => {
      const createTimeout = AbortSignal.timeout.bind(AbortSignal);
      let timeoutCount = 0;
      vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) =>
        ++timeoutCount > Object.keys(UNISWAP_V4_SUBGRAPHS).length
          ? AbortSignal.abort(new DOMException("Exact lookup timed out", "TimeoutError"))
          : createTimeout(milliseconds));
      const exactQueries = mockExact(() => false);
      const result = await fetchUniswapV4Data("graph-key", new Map([["ethereum", ids]]));
      expect(exactQueries).toHaveLength(0);
      expect(result.failedChains).toEqual(["ethereum"]);
      expect(result.chainFailures).toEqual([{ chain: "ethereum", phase: "exact", reason: "http", timedOut: true }]);
    });
  });

  it("records a broad listing timeout with its machine-readable reason and flag", async () => {
    const createTimeout = AbortSignal.timeout.bind(AbortSignal);
    let timeoutCount = 0;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) =>
      ++timeoutCount === 1
        ? AbortSignal.abort(new DOMException("Listing timed out", "TimeoutError"))
        : createTimeout(milliseconds));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { pools: [] } }))));
    const result = await fetchUniswapV4Data("graph-key", new Map());
    expect(result.failedChains).toEqual(["ethereum"]);
    expect(result.chainFailures).toEqual([{ chain: "ethereum", phase: "broad", reason: "http", timedOut: true }]);
  });

  it("paginates the Uni V3 query by embedding the skip offset and page size", () => {
    expect(buildUniV3PoolQuery(0)).toContain(`first: ${UNIV3_POOL_PAGE_SIZE}`);
    expect(buildUniV3PoolQuery(0)).toContain("skip: 0");
    expect(buildUniV3PoolQuery(2000)).toContain("skip: 2000");
    for (const query of [buildUniV3PoolQuery(0), buildUniV3MessariPoolQuery(0)]) expect(query).toContain("_meta { block { timestamp } }");
  });

  it("queries the bounded six-chain Uni V3 family and preserves BSC execution-only candidates", async () => {
    const configuredChains = Object.entries(UNIV3_SUBGRAPHS);
    expect(configuredChains.map(([chain]) => chain)).toEqual([
      "ethereum",
      "base",
      "arbitrum",
      "polygon",
      "celo",
      "bsc",
    ]);

    const token0 = "0x1111111111111111111111111111111111111111";
    const token1 = "0x2222222222222222222222222222222222222222";
    const poolAddress = "0x3333333333333333333333333333333333333333";
    let inFlight = 0;
    let maxInFlight = 0;
    const waveStarted = createDeferred<void>();
    const releaseWave = createDeferred<void>();
    const fetchMock = mockFetch([{
      match: (request) => configuredChains.some(([, subgraphId]) => request.url.endsWith(subgraphId)),
      respond: async (request) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 4) waveStarted.resolve(undefined);
        await releaseWave.promise;
        inFlight--;
        if (request.url.endsWith(UNIV3_SUBGRAPHS.celo)) {
          return {
            body: {
              data: {
                liquidityPools: [
                  {
                    id: poolAddress,
                    inputTokens: [
                      { id: token0, symbol: "USDC", decimals: 6 },
                      { id: token1, symbol: "USDT", decimals: 18 },
                    ],
                    inputTokenBalances: ["500000000000", "500000000000000000000000"],
                    fees: [{ feeType: "FIXED_TRADING_FEE", feePercentage: "0.3" }],
                    // 1.0001^276324 * 10^(6 - 18) ≈ 1 USDT per USDC.
                    tick: "276324",
                    totalValueLockedUSD: "0",
                  },
                ],
              },
            },
          };
        }
        return {
          body: {
            data: {
              pools: [
                uniV3Pool(poolAddress, token0, token1),
              ],
            },
          },
        };
      },
    }], { requireMatch: true });

    const chainAddressToId = new Map(
      configuredChains.map(([chain]) => [`${chain}:${token0}`, "usdc-circle"]),
    );
    const pending = fetchUniV3Data("graph-key", new Map(), chainAddressToId);
    void pending.catch((error: unknown) => waveStarted.reject(error));
    // Failure-only watchdog: release blocked work even if the concurrency cap regresses below four.
    const deadlockGuard = setTimeout(() => waveStarted.reject(new Error("First wave did not start")), 1000);
    try {
      await waveStarted.promise;
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(inFlight).toBe(4);
    } finally {
      clearTimeout(deadlockGuard);
      releaseWave.resolve(undefined);
      await pending;
    }
    const result = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(configuredChains.length);
    expect(maxInFlight).toBe(4);
    expect(fetchMock.getHistory().some(({ url }) => url.endsWith(UNIV3_SUBGRAPHS.bsc))).toBe(true);
    expect(result.uniV3ExecutionCandidates.size).toBe(configuredChains.length);
    const bscKey = buildUniV3ExecutionCandidateKey("bsc", [token0, token1], 3000);
    expect(bscKey).not.toBeNull();
    expect(result.uniV3ExecutionCandidates.get(bscKey!)).toEqual([
      expect.objectContaining({
        chain: "bsc",
        poolAddress,
        feePips: 3000,
      }),
    ]);
    expect(result.uniV3PoolFees.has(`bsc:${poolAddress}`)).toBe(false);
    expect(result.uniV3SymbolFees.has("bsc:USDC:USDT")).toBe(false);
    expect(result.uniV3PriceObs.get("usdc-circle")?.map((observation) => observation.chain)).toEqual([
      "ethereum",
      "base",
      "arbitrum",
      "polygon",
      "celo",
    ]);
  });

  it("stops the Base Uni V3 lane after one full page so the slow Base deployment stays inside the shared per-chain timeout", async () => {
    const token0 = "0x1111111111111111111111111111111111111111";
    const token1 = "0x2222222222222222222222222222222222222222";
    const fullPage = Array.from({ length: UNIV3_POOL_PAGE_SIZE }, (_, i) => (uniV3Pool(`0x${(i + 1).toString(16).padStart(40, "0")}`, token0, token1)));

    const ethBlocks: unknown[] = [1_790_000_000, "1790000001", 0, Math.floor(Date.now() / 1000) + 3600, 1_790_000_002];
    let ethPage = 0;
    const fetchMock = mockFetch([{
      match: (request) => request.url.endsWith(UNIV3_SUBGRAPHS.base),
      respond: () => ({ body: { data: { pools: fullPage } } }),
    }, {
      match: (request) => request.url.endsWith(UNIV3_SUBGRAPHS.ethereum),
      respond: () => ({ body: { data: { pools: fullPage, _meta: { block: { timestamp: ethBlocks[ethPage++] } } } } }),
    }, graphResponse(() => ({ body: { data: { pools: [], liquidityPools: [] } } }))], { requireMatch: true });

    const result = await fetchUniV3Data("graph-key", new Map(), new Map(["ethereum", "base"].map((chain) => [`${chain}:${token0}`, "usdc-circle"])));
    // Each page uses its indexed block (numeric or string); missing, zero, and future clocks stay null (R6).
    const clocks = new Set(result.uniV3PriceObs.get("usdc-circle")!.map((obs) => `${obs.chain}:${obs.observedAt}`));
    expect(clocks).toEqual(new Set(["base:null", "ethereum:1790000000", "ethereum:1790000001", "ethereum:null", "ethereum:1790000002"]));

    expect(result.failedChains).toEqual([]);
    // Base answers a full 1000-pool page in a measured ~8s, and the family's
    // single 15s per-chain signal covers every page, so Base must stop after
    // one page; the other chains keep the full page budget.
    expect(fetchMock.getHistory().filter(({ url }) => url.endsWith(UNIV3_SUBGRAPHS.base)).length)
      .toBe(UNIV3_BASE_POOL_MAX_PAGES);
    expect(fetchMock.getHistory().filter(({ url }) => url.endsWith(UNIV3_SUBGRAPHS.ethereum)).length)
      .toBe(UNIV3_POOL_MAX_PAGES);
    expect(result.uniV3ExecutionCandidates.get(buildUniV3ExecutionCandidateKey("base", [token0, token1], 3000)!))
      .toHaveLength(UNIV3_POOL_PAGE_SIZE);
  });

  it("requests exact V4 PoolKey fields and retains hooked collisions", async () => {
    expect(Object.keys(UNISWAP_V4_SUBGRAPHS)).toEqual([
      "ethereum",
      "base",
      "arbitrum",
      "polygon",
      "bsc",
    ]);
    // PoolKey fields are exercised through the returned collision candidates.

    const token0 = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const token1 = "0xdac17f958d2ee523a2206206994597c13d831ec7";
    let inFlight = 0;
    let maxInFlight = 0;
    const waveStarted = createDeferred<void>();
    const releaseWave = createDeferred<void>();
    const fetchMock = mockFetch([graphResponse(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 4) waveStarted.resolve(undefined);
        await releaseWave.promise;
        inFlight--;
        return {
          body: { data: { pools: [
            {
              id: `0x${"1".repeat(64)}`,
              token0: { id: token0, symbol: "USDC", decimals: "6" },
              token1: { id: token1, symbol: "USDT", decimals: "6" },
              feeTier: "100",
              tickSpacing: "1",
              hooks: "0x0000000000000000000000000000000000000000",
              liquidity: "123456789",
              totalValueLockedUSD: "1000000",
              token0Price: "1",
              token1Price: "1",
            },
            {
              id: `0x${"2".repeat(64)}`,
              token0: { id: token0, symbol: "USDC", decimals: "6" },
              token1: { id: token1, symbol: "USDT", decimals: "6" },
              feeTier: "100",
              tickSpacing: "1",
              hooks: "0x0000000000000000000000000000000000000001",
              liquidity: "0",
              totalValueLockedUSD: "900000",
              token0Price: "1",
              token1Price: "1",
            },
          ] } },
        };
      })], { requireMatch: true });

    const pending = fetchUniswapV4Data("graph-key", new Map());
    void pending.catch((error: unknown) => waveStarted.reject(error));
    // Failure-only watchdog; successful runs wait on the response gate, never the clock.
    const deadlockGuard = setTimeout(() => waveStarted.reject(new Error("First wave did not start")), 1000);
    try {
      await waveStarted.promise;
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(inFlight).toBe(4);
    } finally {
      clearTimeout(deadlockGuard);
      releaseWave.resolve(undefined);
      await pending;
    }
    const result = await pending;
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBe(4);
    const key = buildUniswapV4ExecutionCandidateKey(
      "ethereum",
      [token0, token1],
      100,
    );
    expect(key).not.toBeNull();
    expect(result.uniswapV4ExecutionCandidates.get(key!)?.map((row) => row.hookAddress))
      .toEqual([
        "0x0000000000000000000000000000000000000000",
        "0x0000000000000000000000000000000000000001",
      ]);
    expect(result.uniswapV4ExecutionCandidates.get(key!)?.map((row) => row.activeLiquidity))
      .toEqual(["123456789", "0"]);
  });

  it("reads the Celo lane through the Messari schema with tick spot prices and balance-derived TVL", async () => {
    const usdt = "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e";
    const cusd = "0x765de816845861e75a25fca122bb6898b8b1282a";
    const usdc = "0xceba9300f2b948710d2653dd7b07f33a8b32118c";
    const wars = "0x0dc4f92879b7670e5f4e4e6e3c801d229129d90d";
    const usdtUsdcPool = "0x1a810e0b6c2dd5629afa2f0c898b9512c6f78846";
    const usdtCusdPool = "0x5dc631ad6c26bea1a59fbf2c2680cf3df43d249f";
    const warsUsdtPool = "0x5d8ef8b839be522b9e3d60a51edb5837cd0b2391";
    const unorderedPool = "0x4444444444444444444444444444444444444444";
    const dustPool = "0x5555555555555555555555555555555555555555";
    const tradingFee = (feePercentage: string) => [
      { feeType: "FIXED_PROTOCOL_FEE", feePercentage: "0" },
      { feeType: "FIXED_LP_FEE", feePercentage },
      { feeType: "FIXED_TRADING_FEE", feePercentage },
    ];
    // Live Celo rows (2026-09-28): the deployment prices USD₮ at ~$4.84 and
    // USDC at $0, so its `totalValueLockedUSD` must not reach the lookups.
    const celoPools = [
      {
        id: usdtUsdcPool,
        inputTokens: [
          { id: usdt, symbol: "USD₮", decimals: 6 },
          { id: usdc, symbol: "USDC", decimals: 6 },
        ],
        inputTokenBalances: ["100882319722", "86069486562"],
        fees: tradingFee("0.01"),
        tick: "-2",
        totalValueLockedUSD: "487967.6232870665396164666847742079",
      },
      {
        id: usdtCusdPool,
        inputTokens: [
          { id: usdt, symbol: "USD₮", decimals: 6 },
          { id: cusd, symbol: "cUSD", decimals: 18 },
        ],
        inputTokenBalances: ["412427378097", "229522950517790733582893"],
        fees: tradingFee("0.01"),
        tick: "276321",
        totalValueLockedUSD: "2220257.323562950490716069290656678",
      },
      {
        // Celo block 81923426 (2026-11-04): the quote token's symbol is USD\u20ae.
        id: warsUsdtPool,
        inputTokens: [
          { id: wars, symbol: "wARS", decimals: 18 },
          { id: usdt, symbol: "USD\u20ae", decimals: 6 },
        ],
        inputTokenBalances: ["127281516131062434766767840", "29483491935"],
        fees: tradingFee("0.01"),
        tick: "-350495",
        totalValueLockedUSD: "9000000",
      },
      {
        id: unorderedPool,
        inputTokens: [
          { id: usdc, symbol: "USDC", decimals: 6 },
          { id: usdt, symbol: "USD₮", decimals: 6 },
        ],
        inputTokenBalances: ["100000000000", "100000000000"],
        fees: tradingFee("0.05"),
        tick: "0",
        totalValueLockedUSD: "200000",
      },
      {
        id: dustPool,
        inputTokens: [
          { id: usdt, symbol: "USD₮", decimals: 6 },
          { id: usdc, symbol: "USDC", decimals: 6 },
        ],
        inputTokenBalances: ["1000000000", "1000000000"],
        fees: tradingFee("0.05"),
        tick: "0",
        totalValueLockedUSD: "9000000",
      },
      null,
      { id: "0x66", inputTokens: [null] },
    ];
    const page1 = [...celoPools, ...Array.from({ length: 1000 - celoPools.length }, () => null)];
    let celoCalls = 0;
    const fetchMock = mockFetch([{
      match: (request) => request.url.endsWith(UNIV3_SUBGRAPHS.celo),
      respond: () => ({ body: { data: { liquidityPools: celoCalls++ === 0 ? page1 : [] } } }),
    }, graphResponse(() => ({ body: { data: { pools: [] } } }))], { requireMatch: true });

    const result = await fetchUniV3Data(
      "graph-key",
      new Map(),
      new Map([[`celo:${usdt}`, "usdt-tether"], [`celo:${cusd}`, "cusd-celo"], [`celo:${wars}`, "wars-argentine-peso"]]),
    );

    expect(result.failedChains).toEqual([]);
    const celoRequests = fetchMock.getHistory().filter(({ url }) => url.endsWith(UNIV3_SUBGRAPHS.celo));
    expect(celoRequests).toHaveLength(2);
    expect(JSON.parse(celoRequests[0]!.body ?? "{}").query).toBe(buildUniV3MessariPoolQuery(0, [usdt, cusd, wars]));
    expect(JSON.parse(celoRequests[1]!.body ?? "{}").query).toBe(buildUniV3MessariPoolQuery(1000, [usdt, cusd, wars]));

    // FIXED_TRADING_FEE 0.01% -> 100 pips; the unordered and sub-floor rows are dropped.
    expect(result.uniV3PoolFees.get(`celo:${usdtUsdcPool}`)).toBe(100);
    expect(result.uniV3PoolFees.get(`celo:${usdtCusdPool}`)).toBe(100);
    expect(result.uniV3PoolFees.get(`celo:${warsUsdtPool}`)).toBe(100);
    expect(result.uniV3PoolFees.has(`celo:${unorderedPool}`)).toBe(false);
    expect(result.uniV3PoolFees.has(`celo:${dustPool}`)).toBe(false);

    // Both tokens are references: the tick prices USDT, and the first token
    // anchors balance-derived TVL rather than the ~$488K reported.
    const [usdtObs] = result.uniV3PriceObs.get("usdt-tether") ?? [];
    const usdtPerUsdc = Math.pow(1.0001, -2);
    expect(usdtObs?.chain).toBe("celo");
    expect(usdtObs?.price).toBeCloseTo(usdtPerUsdc, 12);
    expect(usdtObs?.tvl).toBeCloseTo(100_882.319722 + 86_069.486562 / usdtPerUsdc, 3);

    // USD\u20ae is USDT: both non-reference assets retain their measured cross-rate.
    const cusdPerUsdt = Math.pow(1.0001, 276_321) * 1e-12;
    expect(result.uniV3PriceObs.get("cusd-celo")?.[0]?.price).toBeCloseTo(1 / cusdPerUsdt, 12);
    const warsPrice = Math.pow(1.0001, -350_495) * 1e12;
    const [warsObs] = result.uniV3PriceObs.get("wars-argentine-peso") ?? [];
    expect(warsObs).toMatchObject({ chain: "celo", protocol: "uniswap-v3", sourceFamily: "dl" });
    expect(warsObs?.price).toBeCloseTo(warsPrice, 12);
    expect(warsObs?.tvl).toBeCloseTo(29_483.491935 + 127_281_516.13106243 * warsPrice, 3);
    const [cusdCandidate] = result.uniV3ExecutionCandidates.get(
      buildUniV3ExecutionCandidateKey("celo", [usdt, cusd], 100)!,
    ) ?? [];
    expect(cusdCandidate).toMatchObject({ chain: "celo", poolAddress: usdtCusdPool, feePips: 100 });
    expect(cusdCandidate?.token1Price).toBeCloseTo(cusdPerUsdt, 12);
    expect(cusdCandidate?.token0Price).toBeCloseTo(1 / cusdPerUsdt, 12);
    expect(cusdCandidate?.tokens).toEqual([
      { address: usdt, symbol: "USD₮", decimals: 6 },
      { address: cusd, symbol: "cUSD", decimals: 18 },
    ]);
  });

  it("records chains whose subgraph answers with a GraphQL error and no entities", async () => {
    mockFetch([graphResponse(async () => ({
        body: { errors: [{ message: "Type 'Query' has no field 'pools'" }] },
      }))], { requireMatch: true });

    const result = await fetchUniV3Data("graph-key", new Map(), new Map());

    expect([...result.failedChains].sort()).toEqual(Object.keys(UNIV3_SUBGRAPHS).sort());
    expect(result.uniV3PriceObs.size).toBe(0);
  });
});
