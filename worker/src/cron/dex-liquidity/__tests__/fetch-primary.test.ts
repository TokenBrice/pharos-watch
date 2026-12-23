import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/circuit-breaker", () => ({
  shouldAttemptFetch: vi.fn(async () => true),
  recordOutcome: vi.fn(async () => {}),
}));

vi.mock("../../../lib/fetch-retry", () => ({
  fetchJsonWithRetry: vi.fn(async () => ({
    response: new Response("{}", { status: 200 }),
    body: {},
  })),
}));

vi.mock("../../../lib/db-cache", () => ({
  setCache: vi.fn(async () => {}),
  getCache: vi.fn(async () => null),
}));

vi.mock("../../../lib/structured-log", () => ({
  logWorkerEvent: vi.fn(),
}));

vi.mock("../../yield-sync/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../yield-sync/cache")>();

  return {
    ...actual,
    buildDlStablecoinPoolsCache: vi.fn(() => ({})),
  };
});

import { shouldAttemptFetch, recordOutcome } from "../../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { fetchJsonWithRetry } from "../../../lib/fetch-retry";
import { buildDlStablecoinPoolsCache } from "../../yield-sync/cache";
import type { CurveApiPayload, CurvePool, LlamaPool } from "../types";
import { buildKnownPoolAddresses, buildCurveLookups, fetchDataSources } from "../fetch-primary";
import { attachDefiLlamaCurvePoolIdentities } from "../defillama-curve-identity";
import { logWorkerEvent } from "../../../lib/structured-log";
import { buildPoolFingerprint } from "../pool-helpers";
import { buildPoolIdentity } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { CURVE_CHAINS, curvePoolsApiUrl } from "../constants";
import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { CURVE_DOLA_SUSDE_COMPOSITE_POOL_ADDRESS,
CURVE_LUSD_3CRV_METAPOOL_ADDRESS,
CURVE_NXUSD_COMPOSITE_POOL_ADDRESS,
CURVE_USD1_COMPOSITE_POOL_ADDRESS,
} from "@shared/lib/curve-composite-identities";
import { CURVE_R3_METAPOOL_POLICIES, shouldRetainCurveCompositePoolIdentity } from "@shared/lib/curve-composite-policies";
import { buildCurveCompositeMeasuredExecutionTarget } from "../../measured-execution/curve-composite";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { makeApiPool } from "./fetch-primary.test-support";

function makeDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((promiseResolve) => {
    resolve = () => promiseResolve();
  });
  return { promise, resolve };
}

// Generate 1000+ minimal pool entries to pass the DL threshold
const FAKE_DL_POOLS = Array.from({ length: 1001 }, (_, i) => ({
  pool: `pool-${i}`,
  chain: "ethereum",
  project: "aave-v3",
  symbol: `USDC-${i}`,
  tvlUsd: 100000,
  apy: 5,
  apyBase: 5,
  apyReward: 0,
  stablecoin: true,
  exposure: "single",
  underlyingTokens: null,
}));

const PRIMARY_POOL_LOOKUPS = {
  chainAddressToId: new Map<string, string>(),
  symbolToChainScopedIds: new Map([["USDC", new Map([["ethereum", ["usdc-circle"]]])]]),
};

describe("primary identity census", () => {
  it("collapses identical repeats without making derived candidates ambiguous and excludes conflicts", () => {
    const row: LlamaPool = {
      pool: "provider-uuid", chain: "ethereum", project: "uniswap-v3", symbol: "USDC-USDT",
      tvlUsd: 100_000, volumeUsd1d: 10_000, volumeUsd7d: 70_000,
      underlyingTokens: ["0xusdc", "0xusdt"], stablecoin: true,
      apyBase: null, apyReward: null, apy: 0, sigma: 0, exposure: "multi", count: 1,
    };
    const identity = buildPoolIdentity({
      chain: row.chain, protocol: row.project, poolAddressOrId: row.pool,
      tokenAddresses: row.underlyingTokens!, poolType: "uniswap-v3", isStable: true,
    });
    const known = buildKnownPoolAddresses([row, { ...row }], new Set([row.project]), new Map(), new Map());
    expect(known.derivedKeyCounts.get(identity.derivedMatchKey!)).toBe(1);
    expect(known.exactKeys.size).toBe(0);
    const conflicting = buildKnownPoolAddresses([row, { ...row, tvlUsd: 200_000 }],
      new Set([row.project]), new Map(), new Map());
    expect(conflicting.derivedKeyCounts.size).toBe(0);
  });
});

function curveChainFromUrl(url: string): string | null {
  return CURVE_CHAINS.find((chain) => curvePoolsApiUrl(chain) === url) ?? null;
}

const EMPTY_CURVE = { data: { poolData: [] } };

function mockPrimaryFeeds({
  yieldsBody = { data: FAKE_DL_POOLS },
  protocols = [],
  identities = {},
  curve = () => EMPTY_CURVE,
}: {
  yieldsBody?: unknown;
  protocols?: unknown;
  identities?: Record<string, unknown>;
  curve?: (chain: string) => typeof EMPTY_CURVE | null | Promise<typeof EMPTY_CURVE | null>;
}) {
  vi.mocked(fetchJsonWithRetry).mockImplementation(async (input) => {
    const url = new URL(input);
    const respond = (body: unknown) => ({ response: new Response(""), body });
    if (url.pathname.endsWith("/poolsPro")) {
      const body = identities[url.searchParams.get("project") ?? ""];
      return body == null ? null : respond(body);
    }
    if (url.hostname === "yields.llama.fi") return respond(yieldsBody);
    if (url.href.includes("api.llama.fi/protocols")) return protocols === null ? null : respond(protocols);
    const chain = curveChainFromUrl(url.href);
    if (!chain) throw new Error(`Unexpected fetch ${url.href}`);
    const body = await curve(chain);
    return body === null ? null : respond(body);
  });
}

function fetchPrimary(lookups = PRIMARY_POOL_LOOKUPS) {
  return fetchDataSources(null, makeNoopD1(), lookups);
}

describe("fetchDataSources", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(shouldAttemptFetch).mockResolvedValue(true);
    mockPrimaryFeeds({
      protocols: [{ slug: "yearn-finance", category: "Yield Aggregator" }, { slug: "unknown", category: "" }],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips Curve when circuit breaker is open", async () => {
    vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => source !== "curve-liquidity-api");

    const result = await fetchPrimary();
    expect(result?.nonDexProjects).toEqual(new Set(["yearn-finance"]));
    // Curve calls should not have been made
    const curveCalls = vi
      .mocked(fetchJsonWithRetry)
      .mock.calls.filter((call) => curveChainFromUrl(String(call[0])) != null);
    expect(curveCalls).toHaveLength(0);
    expect(result!.dlYieldsAvailable).toBe(true);
  });

  it("caps Curve API fetch concurrency below the DEX job peak", async () => {
    const firstWave = makeDeferred();
    const release = makeDeferred();
    let active = 0;
    let started = 0;
    let maxActive = 0;
    mockPrimaryFeeds({
      curve: async () => {
        started++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (started === 4) firstWave.resolve();
        await release.promise;
        active--;
        return EMPTY_CURVE;
      },
    });
    const pending = fetchPrimary();
    try {
      await firstWave.promise;
      expect(started).toBe(4);
      expect(active).toBe(4);
      release.resolve();
      const result = await pending;
      expect(result).not.toBeNull();
      expect(maxActive).toBe(4);
      expect(active).toBe(0);
    } finally {
      release.resolve();
      await pending;
    }
  });

  it.each([[], ["ethereum"]])("names the failed Curve chains and retains DL-only data when only %j answers", async (...answered: string[]) => {
    mockPrimaryFeeds({ curve: (chain) => answered.includes(chain) ? EMPTY_CURVE : null });

    const result = await fetchPrimary();

    expect(result!.dlYieldsAvailable).toBe(true);
    expect(result!.curveFailedChains).toEqual(CURVE_CHAINS.filter((chain) => !answered.includes(chain)));
    // A fan-out is successful only when every leg answered, so a persistent
    // per-chain outage can open the shared circuit instead of being reset by
    // the one chain that still works.
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), "curve-liquidity-api", false);
  });

  it("returns null when both DL and Curve fail (catastrophic)", async () => {
    vi.mocked(fetchJsonWithRetry).mockResolvedValue(null);

    const result = await fetchPrimary();
    expect(result).toBeNull();
    // The shared breaker must learn the DL yields leg failed, not stay silent.
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), "defillama-yields", false);
  });

  it("compacts raw yields before Curve while preserving raw cache, fallback, and count semantics", async () => {
    const trackedAddress = "0x1111111111111111111111111111111111111111";
    const makePool = (overrides: Partial<LlamaPool>): LlamaPool => ({
      pool: "untracked",
      chain: "ethereum",
      project: "untracked-project",
      symbol: "UNKNOWN-QUOTE",
      tvlUsd: 100_000,
      volumeUsd1d: 10_000,
      volumeUsd7d: 70_000,
      stablecoin: false,
      underlyingTokens: ["0x2222222222222222222222222222222222222222"],
      apyBase: null,
      apyReward: null,
      apy: 0,
      sigma: 0,
      exposure: "single",
      count: 20,
      ...overrides,
    });
    const trackedPool = makePool({
      pool: "tracked",
      project: "tracked-project",
      exposure: "multi",
      underlyingTokens: [trackedAddress, "0x3333333333333333333333333333333333333333"],
    });
    const yieldCacheOnlyPool = makePool({
      pool: "yield-cache-only",
      stablecoin: true,
    });
    const fallbackOnlyPool = makePool({
      pool: "fallback-only",
      project: "fallback-only-project",
      exposure: "multi",
    });
    // A relevant row with a malformed symbol stays in the yield cache so the
    // reader names its id as unavailable instead of the pin reading as dead.
    const symbolLessPool = { ...makePool({ pool: "symbol-less", stablecoin: true }), symbol: undefined } as unknown as LlamaPool;
    const rawPools = [
      trackedPool,
      yieldCacheOnlyPool,
      fallbackOnlyPool,
      symbolLessPool,
      ...Array.from({ length: 997 }, (_, index) => makePool({ pool: `untracked-${index}` })),
    ];
    const chainAddressToId = new Map([[`ethereum:${trackedAddress}`, "tracked-coin"]]);
    const lookupGetSpy = vi.spyOn(chainAddressToId, "get");

    mockPrimaryFeeds({
      yieldsBody: { data: rawPools },
      curve: () => {
        expect(lookupGetSpy).toHaveBeenCalled();
        return EMPTY_CURVE;
      },
    });

    const result = await fetchPrimary({
      chainAddressToId,
      symbolToChainScopedIds: new Map(),
    });

    expect(result).not.toBeNull();
    expect(result).toMatchObject({ rawPoolCount: 1_001, pools: [trackedPool] });
    expect(result!.dexProjects).toContain("fallback-only-project");
    expect(vi.mocked(buildDlStablecoinPoolsCache)).toHaveBeenCalledWith([
      expect.objectContaining({ pool: "yield-cache-only" }),
      expect.objectContaining({ pool: "symbol-less", symbol: undefined }),
    ]);
  });

  it.each([
    { name: "available", protocols: [] },
    { name: "unavailable", protocols: null },
    { name: "malformed", protocols: { protocols: [] } },
  ])("normalizes the reviewed EURW alias without changing yields when protocols is $name", async ({ protocols }) => {
    const uuid = "c57840e5-a0e1-5b7c-9627-3afbfbd33bcd";
    const token0 = "0x1111b3ded9f1fe1801ad4ebef8e2788183a24111";
    const token1 = "0x754704bc059f8c67012fed69bc8a327a5aafb603";
    const row = { ...FAKE_DL_POOLS[0], pool: uuid, chain: "Monad", project: "uniswap-v3",
      symbol: "EURW-USDC", exposure: "multi", underlyingTokens: [token0, token1], poolMeta: "0.01%" };
    mockPrimaryFeeds({ yieldsBody: { data: [row, ...FAKE_DL_POOLS] }, protocols });
    const result = await fetchPrimary({
      chainAddressToId: new Map([[`monad:${token0}`, "eurw-newrails"], [`monad:${token1}`, "usdc-circle"]]),
      symbolToChainScopedIds: new Map(),
    });
    expect(result?.pools).toEqual([expect.objectContaining({
      pool: "0xe153201e40f50ebc9da7be3aa9c419f185c97f44", tvlUsd: 100_000, poolMeta: "0.01%",
    })]);
    expect(result?.dlYieldsAvailable).toBe(true);
    expect(recordOutcome).not.toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, false);
    // An unavailable or non-array protocols payload is still a recorded DL failure.
    if (protocols === null || !Array.isArray(protocols)) {
      expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), "defillama-protocols", false);
    }
    expect(vi.mocked(buildDlStablecoinPoolsCache)).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ pool: "pool-0", tvlUsd: 100_000 }),
    ]));
    expect(vi.mocked(buildDlStablecoinPoolsCache)).not.toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ pool: "0xe153201e40f50ebc9da7be3aa9c419f185c97f44" }),
    ]));
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.some(([url]) => String(url).includes("poolsPro"))).toBe(false);
  });

  it("names every DEX project's pools, drops Fables stakes and reports a failed identity read", async () => {
    // Captured 2026-12-23; the fables row is the staked share of a V4 pool.
    const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", usdg = "0x5fc5360d0400a0fd4f2af552add042d716f1d168", pyusd = "0x6c3ea9036406852006290770bedfcaba0e23a0e8";
    const mk = (pool: string, project: string, chain: string, underlyingTokens: string[], tvlUsd: number) =>
      ({ ...FAKE_DL_POOLS[0], pool, project, chain, underlyingTokens, tvlUsd, exposure: "multi" });
    const ray = mk("709f121d-d3b4-44da-b3d0-47bc16f5400b", "raydium-amm", "Solana", ["So11111111111111111111111111111111111111112", usdc], 5_333_055);
    const orca = mk("a5c85bc8-eb41-45c0-a520-d18d7529c0d8", "orca-dex", "Solana", ray.underlyingTokens, 14_984_128);
    const fables = mk("ead44bac-2f4e-52ce-8990-9ff9ab787d7a", "fables", "Robinhood Chain", ["0x0bd7d308f8e1639fab988df18a8011f41eacad73", usdg], 550_030);
    const v4 = mk("0899ff3d-adc8-4dae-a516-a94998db3332", "uniswap-v4", "Ethereum", [pyusd, "0xdc035d45d973e3ec169d2276ddab16f1e407384f"], 100_125_999);
    const lending = mk("lending-row", "kamino-lend", "Solana", ray.underlyingTokens, 1e6);
    const v4Id = "0xe63e32b2ae40601662f760d6bf5d771057324fbd97784fe1d3717069f7b75d45", rayId = "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv";
    mockPrimaryFeeds({
      yieldsBody: { data: [ray, fables, orca, v4, lending, ...FAKE_DL_POOLS] },
      protocols: ["raydium-amm", "fables", "orca-dex", "uniswap-v4"].map((slug) => ({ slug, category: "Dexs" })),
      identities: {
        "raydium-amm": { data: [{ ...ray, pool_old: rayId, tvlUsd: 1 }] },
        "uniswap-v4": { data: [{ ...v4, pool_old: `${v4Id}-ethereum-uniswap-v4`, tvlUsd: 1 }] },
      },
    });
    const result = await fetchPrimary({ symbolToChainScopedIds: new Map(), chainAddressToId: new Map(
      [[`solana:${usdc}`, "usdc-circle"], [`robinhood:${usdg}`, "usdg-paxos"], [`ethereum:${pyusd}`, "pyusd-paypal"]]) });
    expect(result!.pools.map((pool) => [pool.pool, pool.tvlUsd]))
      .toEqual([[rayId, 5_333_055], [orca.pool, 14_984_128], [v4Id, 100_125_999], ["lending-row", 1e6]]);
    expect(result!.poolIdentityFailedProjects).toEqual(["orca-dex"]);
    expect(vi.mocked(buildDlStablecoinPoolsCache)).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ pool: "pool-0" })]));
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.filter(([url]) => String(url).includes("poolsPro")).map(([url, , retries, options]) => [String(url).split("=")[1], retries, options]))
      .toEqual([["uniswap-v4", 4], ["raydium-amm", 8], ["orca-dex", 8]].map(([project, mib]) => [project, 0, { timeoutMs: 10_000, maxResponseBytes: Number(mib) * 1024 * 1024 }]));
  });

  it("attaches Curve poolsPro identities and reports ok/partial/unavailable", async () => {
    const E = "Ethereum", x = (c: string) => `0x${c.repeat(40)}`, t = "12345678".split("").map(x), a = x("a"), b = x("b"), c = x("c"), t2 = t.slice(0, 2), t3 = [t[0]!, t[2]!];
    const mk = (pool: string, underlyingTokens = t2, chain = E, tvlUsd = 1e5): LlamaPool => ({ ...FAKE_DL_POOLS[0], pool, chain, project: "curve-dex", symbol: "A-B", exposure: "multi", underlyingTokens, tvlUsd, volumeUsd1d: null, volumeUsd7d: null, sigma: 0, count: 1 });
    const pr = (pool: string, pool_old: string, underlyingTokens = t2, chain = E, poolTokenAddress?: string) => ({ pool, chain, project: "curve-dex", pool_old, underlyingTokens, poolTokenAddress });
    const ps = [mk("u2"), mk("u8", t, "Gnosis"), mk("ub"), mk("ud"), mk("i1"), mk("i2", t3)], att = attachDefiLlamaCurvePoolIdentities;
    expect([att(ps, { data: [pr("u2", `${a}-ethereum`, [t[1]!, t[0]!], E, a), pr("u8", `${b}-xdai`, t, "Gnosis"), pr("ub", `${x("f")}-ethereum`, t2, E, b), pr("ud", `${x("d")}-ethereum`), pr("ud", `${x("e")}-ethereum`), pr("i1", `${c}-ethereum`), pr("i2", `${c}-ethereum`, t3)] }), ...ps.map((p) => p.pool)]).toEqual([2, a, b, "ub", "ud", "i1", "i2"]);
    expect([att([ps[2]!], null), att([ps[2]!], { data: Array(2001).fill({}) })]).toEqual([0, 0]);
    for (const [st, n] of [["ok", 2], ["partial", 1], ["unavailable", 0]] as const) {
      const r1 = mk("u1", t2, E, 123456), r2 = mk("u2", t3, E, 5e4);
      mockPrimaryFeeds({
        yieldsBody: { data: [r1, r2, ...FAKE_DL_POOLS] },
        identities: { "curve-dex": n ? { data: [
          { ...r1, pool_old: `${a}-ethereum`, tvlUsd: 1 },
          ...(n > 1 ? [{ ...r2, pool_old: `${b}-ethereum`, tvlUsd: 2 }] : []),
        ] } : null },
      });
      const r = await fetchPrimary({ chainAddressToId: new Map([[`ethereum:${t[0]!}`, "usdc-circle"]]), symbolToChainScopedIds: new Map() });
      expect([Object.values(r!.curveIdentityAttachment!), r!.pools.map((p) => [p.pool, p.tvlUsd])]).toEqual([[2, n, 2 - n, st], [[n ? a : "u1", 123456], [n > 1 ? b : "u2", 5e4]]]);
      expect(vi.mocked(buildDlStablecoinPoolsCache)).not.toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ pool: a })]));
    }
  });

  it.each([null, { data: null }, { data: {} }])("keeps malformed transport envelopes source-wide (%j)", async (body) => {
    mockPrimaryFeeds({ yieldsBody: body, curve: () => null });
    expect(await fetchPrimary()).toBeNull();
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, false);
  });

  it.each(["symbol", "underlyingTokens", "null-row"] as const)("quarantines malformed %s while retaining healthy tracked pools and attributed quality deficits", async (field) => {
    const malformedPool = (field === "null-row" ? null : {
      ...FAKE_DL_POOLS[0],
      ...(field === "symbol" ? { symbol: null } : { underlyingTokens: [42] }),
    }) as unknown as LlamaPool;

    mockPrimaryFeeds({ yieldsBody: { data: [malformedPool, ...FAKE_DL_POOLS.slice(1)] } });

    const result = await fetchPrimary();

    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      pools: FAKE_DL_POOLS.slice(1),
      rawPoolCount: FAKE_DL_POOLS.length,
      dlYieldsAvailable: true,
      poolRejections: [{
        reason: "invalid-pool-identity",
        count: 1,
        poolIds: [field === "null-row" ? "unknown" : "pool-0"],
        tvlUsd: field === "null-row" ? 0 : FAKE_DL_POOLS[0].tvlUsd,
      }],
    });
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, true);
    expect(vi.mocked(logWorkerEvent)).toHaveBeenCalledWith(expect.objectContaining({
      event: "defillama-pools-quarantined",
      metadata: {
        reason: "invalid-pool-identity",
        rejectedPoolCount: 1,
        poolIds: [field === "null-row" ? "unknown" : "pool-0"],
      },
    }));
  });
});

describe("buildCurveLookups", () => {
  it("fetches Taiko from API Core without admitting it to the Curve Lite reserve model", async () => {
    expect(CURVE_CHAINS).toContain("plasma");
    expect(curvePoolsApiUrl("plasma")).toBe("https://api-core.curve.finance/v1/getPools/all/plasma");
    expect(curvePoolsApiUrl("taiko")).toBe("https://api-core.curve.finance/v1/getPools/all/taiko");
    expect(curvePoolsApiUrl("monad")).toBe("https://api-core.curve.finance/v1/getPools/all/monad");
    expect(curvePoolsApiUrl("gnosis")).toBe("https://api.curve.finance/v1/getPools/all/xdai");
    expect(CURVE_LITE_DEPLOYMENTS.has("taiko")).toBe(false);

    const pool = makeApiPool("0x1111111111111111111111111111111111111111", [
      { symbol: "USDC", address: "0xusdc" }, { symbol: "USDT", address: "0xusdt" },
    ]);
    const { curvePoolMap } = await buildCurveLookups(
      CURVE_CHAINS.map((chain) => chain === "taiko" ? { data: { poolData: [pool as CurvePool] } } : null),
      new Map(), new Map(), new Map(),
    );
    expect(curvePoolMap.get(`taiko:${pool.address}`)).toMatchObject({ poolAddress: pool.address });
    expect(curvePoolMap.get(`taiko:${pool.address}`)?.liteNgCoins).toBeUndefined();
  });

  it.each([
    ["poolBalance", undefined], ["poolBalance", null], ["poolBalance", ""],
    ["poolBalance", "100oops"], ["poolBalance", "Infinity"], ["poolBalance", "NaN"],
    ["poolBalance", "-1"], ["decimals", undefined], ["decimals", ""],
    ["decimals", "6oops"], ["decimals", "6.5"], ["decimals", "-1"],
    ["decimals", "256"], ["decimals", "Infinity"], ["usdPrice", undefined],
    ["usdPrice", Number.NaN], ["usdPrice", Infinity], ["usdPrice", 0], ["usdPrice", -1],
    ["usdPrice", "1"],
  ])("retains Curve identity and TVL but withholds incomplete %s=%s balance evidence", async (field, value) => {
    const address = "0x1111111111111111111111111111111111111111";
    const pool = makeApiPool(address, [
      { symbol: "USDC", address: "0xusdc" }, { symbol: "USDT", address: "0xusdt" },
    ]);
    Object.assign(pool.coins[0]!, { [field!]: value });
    const { curvePoolMap, priceObservations } = await buildCurveLookups(
      [{ data: { poolData: [pool] } }] as CurveApiPayload[],
      new Map([["USDC", ["usdc-circle"]]]), new Map(), new Map(),
    );
    expect(curvePoolMap.get(`ethereum:${address}`)).toMatchObject({
      poolAddress: address, tvl: 200_000, balanceRatio: null, tokenPrices: {},
    });
    expect(curvePoolMap.get(`ethereum:${address}`)?.balanceDetails).toBeUndefined();
    expect(curvePoolMap.get(`ethereum:${address}`)?.executionCoins).toBeUndefined();
    expect(priceObservations.size).toBe(0);

    const lite = await buildCurveLookups(
      CURVE_CHAINS.map((chain) => chain === "monad" ? { data: { poolData: [{ ...pool, registryId: "factory-stable-ng" } as CurvePool] } } : null),
      new Map(), new Map(), new Map(),
    );
    expect(lite.curvePoolMap.get(`monad:${address}`)?.liteNgCoins).toEqual(
      field === "decimals" ? undefined : pool.coins.map(({ address, symbol, decimals }) => ({ address, symbol, decimals: Number(decimals) })),
    );
    expect(lite.curvePoolMap.get(`monad:${address}`)?.balanceRatio).toBeNull();
  });

  it.each(["0", " +0e0 "])("keeps explicit Curve zero %s measured", async (zero) => {
    const pool = makeApiPool("0xpool", [
      { symbol: "USDC", address: "0xusdc" }, { symbol: "USDT", address: "0xusdt" },
    ]);
    pool.coins[0]!.poolBalance = zero;
    const { curvePoolMap } = await buildCurveLookups(
      [{ data: { poolData: [pool] } }] as CurveApiPayload[],
      new Map([["USDC", ["usdc-circle"]]]), new Map(), new Map(),
    );
    expect(curvePoolMap.get("ethereum:0xpool")).toMatchObject({
      balanceRatio: 0,
      balanceDetails: [
        { symbol: "USDC", balancePct: 0, isTracked: true },
        { symbol: "USDT", balancePct: 100, isTracked: false },
      ],
    });
  });

  it.each([["12398938862749059986430614", 0.8901], ["11036306658186216357784388", undefined]])(
    "sizes the reviewed LUSD/3CRV lock from LP supply %s", async (totalSupply, lpShare) => {
      const pool = { ...makeApiPool("0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA", [{ symbol: "A", address: "0x1" }, { symbol: "B", address: "0x2" }]), totalSupply };
      const { curvePoolMap } = await buildCurveLookups([{ data: { poolData: [pool] } }] as CurveApiPayload[], new Map(), new Map(), new Map());
      expect(curvePoolMap.get("ethereum:0xed279fdd11ca84beef15af5d39bb4d4bee23f0ca")?.permanentLiquidity?.lpShare).toBe(lpShare);
    });

  it("withholds overflowed Curve USD legs and aggregate balances", async () => {
    for (const usdPrice of [2, 1]) {
      const pool = makeApiPool("0xpool", [
        { symbol: "USDC", address: "0xusdc" }, { symbol: "USDT", address: "0xusdt" },
      ]);
      for (const coin of pool.coins) Object.assign(coin, { poolBalance: "1e308", decimals: "0", usdPrice });
      const { curvePoolMap } = await buildCurveLookups(
        [{ data: { poolData: [pool] } }] as CurveApiPayload[], new Map(), new Map(), new Map(),
      );
      expect(curvePoolMap.get("ethereum:0xpool")?.balanceRatio).toBeNull();
      expect(curvePoolMap.get("ethereum:0xpool")?.balanceDetails).toBeUndefined();
    }
  });

  it("uses one computed Curve USD balance surface for ratio and balance details", async () => {
    const addr = "0x1111111111111111111111111111111111111111";
    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const usdt = "0xdac17f958d2ee523a2206206994597c13d831ec7";
    const pool = makeApiPool(addr, [{ symbol: "USDC", address: usdc }, { symbol: "USDT", address: usdt }]);
    pool.coins[0]!.poolBalance = "120000000000";
    pool.coins[1]!.poolBalance = "80000000000";
    const { curvePoolMap, priceObservations } = await buildCurveLookups(
      [{ generatedTimeMs: 1_800_000_000_000, readStartedAtSec: 1_800_000_240, data: { poolData: [pool] } }] as CurveApiPayload[],
      new Map([["USDC", ["usd-coin"]], ["USDT", ["tether"]]]),
      new Map([["USDC", new Map([["ethereum", ["usd-coin"]]])], ["USDT", new Map([["ethereum", ["tether"]]])]]),
      new Map([[`ethereum:${usdc}`, "usd-coin"], [`ethereum:${usdt}`, "tether"]]),
    );

    const entry = curvePoolMap.get(`ethereum:${addr}`);
    expect(entry).toBeDefined();
    expect(entry!.priceObservedAt).toBeNull();
    expect(entry!.poolCoins).toBeUndefined();
    expect(curvePoolMap.get("ethereum:USDC-USDT")).toBe(entry);
    expect(entry!.tokenPrices).toEqual({ "usd-coin": 1, tether: 1 });
    expect(entry!.balanceRatio).toBeCloseTo(80_000 / 120_000, 5);
    expect(entry!.balanceDetails).toEqual([
      { symbol: "USDC", balancePct: 60, isTracked: true },
      { symbol: "USDT", balancePct: 40, isTracked: true },
    ]);
    const expectedObs = { price: 1, tvl: 200_000, chain: "ethereum", protocol: "curve", poolKey: `ethereum:${addr}`, identityConfidence: "exact", sourceFamily: "dl" };
    expect(priceObservations.get("usd-coin")).toEqual([expect.objectContaining({ ...expectedObs, observedAt: null })]);
    expect(priceObservations.get("tether")).toEqual([expect.objectContaining(expectedObs)]);
  });

  it("retains every reviewed shadow metapool physical identity and no address variants", () => {
    const poolIdentities = CURVE_R3_METAPOOL_POLICIES.map((policy) => [policy.chain, policy.poolAddress] as const);
    expect(poolIdentities.length).toBeGreaterThan(0);
    for (const [chain, poolAddress] of poolIdentities) {
      expect(shouldRetainCurveCompositePoolIdentity(chain, poolAddress)).toBe(true);
      expect(
        shouldRetainCurveCompositePoolIdentity(
          chain,
          `${poolAddress.slice(0, -1)}${poolAddress.endsWith("0") ? "1" : "0"}`,
        ),
      ).toBe(false);
    }
  });

  it("retains extra physical coin identity only for reviewed composite Curve pools", async () => {
    const makeCompositePool = (
      address: string,
      isMetaPool: boolean,
      coins: Array<{ symbol: string; address: string; decimals: string; isBasePoolLpToken?: boolean }>,
      basePoolAddress: string | null = null,
    ) => ({
      ...makeApiPool(address, coins),
      isMetaPool,
      basePoolAddress,
      coins: coins.map((coin) => ({ ...coin, poolBalance: "1000000000000000000", usdPrice: 1 })),
    });
    const usd1BasePool = "0x4f493b7de8aac7d55f71853688b1f7c8f0243c85";
    const unreviewedAddr = "0x1111111111111111111111111111111111111111";
    const curvePayloads = [{
      data: {
        poolData: [
          makeCompositePool(CURVE_DOLA_SUSDE_COMPOSITE_POOL_ADDRESS, false, [
            { symbol: "DOLA", address: "0x865377367054516e17014ccded1e7d814edc9ce4", decimals: "18" },
            { symbol: "sUSDe", address: "0x9d39a5de30e57443bff2a8307a4256c8797a3497", decimals: "18" },
          ]),
          makeCompositePool(CURVE_USD1_COMPOSITE_POOL_ADDRESS, true, [
            { symbol: "USD1", address: "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", decimals: "18" },
            { symbol: "crv2pool", address: usd1BasePool, decimals: "18", isBasePoolLpToken: true },
          ], usd1BasePool),
          makeCompositePool(unreviewedAddr, true, [
            { symbol: "OTHER", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: "6" },
            { symbol: "otherLP", address: "0x2222222222222222222222222222222222222222", decimals: "18", isBasePoolLpToken: true },
          ], "0x2222222222222222222222222222222222222222"),
        ],
      },
    }];

    const { curvePoolMap } = await buildCurveLookups(curvePayloads, new Map(), new Map(), new Map());

    expect(curvePoolMap.get(`ethereum:${CURVE_DOLA_SUSDE_COMPOSITE_POOL_ADDRESS}`)?.poolCoins).toHaveLength(2);
    expect(curvePoolMap.get(`ethereum:${CURVE_USD1_COMPOSITE_POOL_ADDRESS}`)?.poolCoins).toEqual([
      expect.objectContaining({ symbol: "USD1", isBasePoolLpToken: false }),
      expect.objectContaining({ address: usd1BasePool, symbol: "crv2pool", isBasePoolLpToken: true }),
    ]);
    expect(curvePoolMap.get(`ethereum:${unreviewedAddr}`)?.poolCoins).toBeUndefined();
    expect(curvePoolMap.get(`ethereum:${unreviewedAddr}`)?.basePoolAddress).toBeUndefined();
  });

  it("retains exact NXUSD metapool underlying output identity only on the reviewed pool", async () => {
    const avalancheIndex = CURVE_CHAINS.indexOf("avalanche");
    const basePoolAddress = "0x7f90122BF0700F9E7e1F688fe926940E8839F353";
    const pool = {
      ...makeApiPool(CURVE_NXUSD_COMPOSITE_POOL_ADDRESS, [], 328_267),
      name: "NXUSD/av3CRV",
      amplificationCoefficient: "200",
      isMetaPool: true,
      registryId: "factory",
      creationTs: 0,
      basePoolAddress,
      coins: [
        { symbol: "NXUSD", address: "0xF14f4CE569cB3679E99d5059909E23B07bd2F387", poolBalance: "375108949072839290225563", usdPrice: 0.8094, decimals: "18", isBasePoolLpToken: false },
        { symbol: "av3CRV", address: "0x1337BedC9D22ecbe766dF105c9623922A27963EC", poolBalance: "21712968896565567155722", usdPrice: 1.135, decimals: "18", isBasePoolLpToken: true },
      ],
      underlyingCoins: [
        { symbol: "NXUSD", address: "0xF14f4CE569cB3679E99d5059909E23B07bd2F387", usdPrice: 0.8094, decimals: "18" },
        { symbol: "avDAI", address: "0x47AFa96Cdc9fAb46904A55a6ad4bf6660B53c38a", usdPrice: 0.99989, decimals: "18" },
        { symbol: "avUSDC", address: "0x46A51127C3ce23fb7AB1DE06226147F446e4a857", usdPrice: 0.99986, decimals: "6" },
        { symbol: "avUSDT", address: "0x532E6537FEA298397212F09A61e03311686f548e", usdPrice: 0.99882, decimals: "6" },
      ],
    } as CurvePool;
    const curvePayloads = CURVE_CHAINS.map(() => null) as Array<{ data: { poolData: CurvePool[] } } | null>;
    curvePayloads[avalancheIndex] = {
      data: { poolData: [pool, { ...pool, address: "0x1111111111111111111111111111111111111111" }] },
    };

    const { curvePoolMap } = await buildCurveLookups(curvePayloads, new Map(), new Map(), new Map());

    expect(curvePoolMap.get(`avalanche:${CURVE_NXUSD_COMPOSITE_POOL_ADDRESS}`)).toMatchObject({
      basePoolAddress,
      poolCoins: [
        { symbol: "NXUSD", decimals: 18, isBasePoolLpToken: false },
        { symbol: "av3CRV", decimals: 18, isBasePoolLpToken: true },
      ],
      underlyingCoins: [
        { symbol: "NXUSD", decimals: 18 },
        { symbol: "avDAI", decimals: 18 },
        { address: "0x46A51127C3ce23fb7AB1DE06226147F446e4a857", symbol: "avUSDC", decimals: 6, usdPrice: 0.99986 },
        { symbol: "avUSDT", decimals: 6 },
      ],
    });
    expect(curvePoolMap.get("avalanche:0x1111111111111111111111111111111111111111")?.underlyingCoins).toBeUndefined();
  });

  it("skips Curve fingerprinting for malformed coin addresses while preserving later pools", async () => {
    const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
    const p1 = "0x1111111111111111111111111111111111111111";
    const p2 = "0x2222222222222222222222222222222222222222";
    const { curvePoolMap, priceObservations } = await buildCurveLookups(
      [{
        data: {
          poolData: [
            makeApiPool(p1, [{ symbol: "USDC", address: null }, { symbol: "USDT", address: USDT }]),
            makeApiPool(p2, [{ symbol: "USDC", address: USDC }, { symbol: "USDT", address: USDT }]),
          ],
        },
      }] as never,
      new Map([["USDC", ["usd-coin"]]]),
      new Map([["USDC", new Map([["ethereum", ["usd-coin"]]])]]),
      new Map([[`ethereum:${USDC}`, "usd-coin"]]),
    );

    expect(curvePoolMap.has(`ethereum:${p1}`)).toBe(true);
    expect(curvePoolMap.has(`ethereum:${p2}`)).toBe(true);
    expect(curvePoolMap.get(`fp:ethereum:curve:${[USDC, USDT].sort().join(":")}`)).toBe(curvePoolMap.get(`ethereum:${p2}`));
    expect(priceObservations.get("usd-coin")).toEqual(
      expect.arrayContaining([expect.objectContaining({ poolKey: `ethereum:${p2}`, identityConfidence: "exact" })]),
    );
  });

  it("quarantines malformed Curve rows individually and marks the chain census incomplete", async () => {
    const x = (c: string) => `0x${c.repeat(40)}`;
    const good = makeApiPool(x("1"), [{ symbol: "USDC", address: x("a") }, { symbol: "USDT", address: x("b") }]);
    const later = makeApiPool(x("2"), [{ symbol: "USDC", address: x("a") }, { symbol: "DAI", address: x("c") }]);
    const throwing = makeApiPool(x("3"), [{ symbol: "A", address: 5 }, { symbol: "B", address: 6 }]);
    const { curvePoolMap, curveIncompleteCensusChains } = await buildCurveLookups(
      [{ data: { poolData: [good, null, { ...good, address: 42 }, { ...good, coins: "bad" }, throwing, later] } }] as never,
      new Map(), new Map(), new Map(),
    );
    expect([x("1"), x("2"), x("3")].map((address) => curvePoolMap.has(`ethereum:${address}`))).toEqual([true, true, false]);
    expect([...curveIncompleteCensusChains]).toEqual(["ethereum"]);
    const twin = makeApiPool(x("4"), good.coins), fp = `fp:ethereum:curve:${x("a")}:${x("b")}`;
    const clean = await buildCurveLookups(
      [{ data: { poolData: [good, { ...twin, isBroken: true, amplificationCoefficient: null }] } }] as never,
      new Map(), new Map(), new Map(),
    );
    expect(clean.curveIncompleteCensusChains.size).toBe(0);
    // Malformed A (null or trailing junk) or numeric registryId is quarantined before any map mutation.
    for (const bad of [
      { ...twin, amplificationCoefficient: null },
      { ...twin, amplificationCoefficient: "100oops" },
      { ...twin, registryId: 42 },
    ]) {
      const out = await buildCurveLookups([{ data: { poolData: [good, bad] } }] as never, new Map(), new Map(), new Map());
      expect([[...out.curvePoolMap.keys()].filter((key) => key.includes(x("4")) || key.startsWith("fp:")), [...out.curveIncompleteCensusChains],
        out.curvePoolCandidatesByFingerprint.get(fp)?.map((c) => c.poolAddress)]).toEqual([[fp], ["ethereum"], [x("1")]]);
    }
  });

  it("indexes pools by coin-set fingerprint and fails closed on duplicates", async () => {
    const x = (c: string) => `0x${c.repeat(40)}`, USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7", FRAX = "0x853d955acef822db058eb8505911ed77f175b99e";
    const ab = [{ symbol: "USDC", address: USDC }, { symbol: "USDT", address: USDT }], af = [{ symbol: "USDC", address: USDC }, { symbol: "FRAX", address: FRAX }];
    const poolData = [makeApiPool(x("1"), ab), makeApiPool(x("2"), af), makeApiPool(x("3"), ab), makeApiPool(x("4"), af, 40)] as CurvePool[];
    const { curvePoolMap, curvePoolCandidatesByFingerprint, curveBelowFloorTwinFingerprints } = await buildCurveLookups([{ data: { poolData } }], new Map(), new Map(), new Map());
    const dupFp = `fp:ethereum:curve:${[USDC, USDT].sort().join(":")}`, uniqFp = `fp:ethereum:curve:${[USDC, FRAX].sort().join(":")}`, uEnt = curvePoolMap.get(`ethereum:${x("2")}`);
    expect([curvePoolMap.has(dupFp), curvePoolMap.has("ethereum:USDC-USDT"), curvePoolCandidatesByFingerprint.get(dupFp)?.map((e) => e.poolAddress)]).toEqual([false, false, [x("1"), x("3")]]);
    expect([curvePoolMap.get(uniqFp), curvePoolCandidatesByFingerprint.get(uniqFp), curvePoolMap.has(`ethereum:${x("1")}`), curvePoolMap.has(`ethereum:${x("3")}`), curvePoolMap.has(`ethereum:${x("4")}`)]).toEqual([uEnt, [uEnt], true, true, true]);
    const rev = await buildCurveLookups([{ data: { poolData: [...poolData].reverse() } }], new Map(), new Map(), new Map());
    for (const r of [{ curveBelowFloorTwinFingerprints, curvePoolMap }, rev]) {
      expect([r.curveBelowFloorTwinFingerprints.has(uniqFp), r.curvePoolMap.get("ethereum:FRAX-USDC")?.poolAddress]).toEqual([true, uEnt?.poolAddress]);
    }
  });

  it("keeps one exact fingerprint when Curve exposes the same physical pool through two registries", async () => {
    const LUSD = "0x5f98805a4e8be255a32880fdec7f6728c6568ba0";
    const THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
    const makeRegistryView = (registryId: "main" | "factory") => ({
      ...makeApiPool(CURVE_LUSD_3CRV_METAPOOL_ADDRESS, [], 11_900_000),
      name: "LUSD/3Crv",
      amplificationCoefficient: "500",
      isMetaPool: true,
      registryId,
      usdTotalExcludingBasePool: 1_700_000,
      basePoolAddress: "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",
      underlyingCoins: [],
      coins: [
        { symbol: "LUSD", address: LUSD, poolBalance: "1683708673575847743884936", usdPrice: 1, decimals: "18", isBasePoolLpToken: false },
        { symbol: "3Crv", address: THREE_CRV, poolBalance: "9827744887275855307610500", usdPrice: 1, decimals: "18", isBasePoolLpToken: true },
      ],
    });

    const { curvePoolMap, curvePoolCandidatesByFingerprint } = await buildCurveLookups(
      [{ data: { poolData: [makeRegistryView("main"), makeRegistryView("factory")] } }],
      new Map(),
      new Map(),
      new Map([[`ethereum:${LUSD}`, "lusd-liquity"]]),
    );

    const fingerprint = buildPoolFingerprint("ethereum", "curve", [LUSD, THREE_CRV]);
    if (!fingerprint) throw new Error("expected a complete LUSD/3Crv fingerprint");
    const addressEntry = curvePoolMap.get(`ethereum:${CURVE_LUSD_3CRV_METAPOOL_ADDRESS}`);
    expect(addressEntry?.registryId).toBe("factory");
    expect(addressEntry?.tvl).toBe(11_900_000); // with the 3Crv leg, not usdTotalExcludingBasePool
    expect(addressEntry?.curveBasePoolOverlap).toMatchObject({
      basePoolKey: "ethereum:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",
    });
    expect(addressEntry?.curveBasePoolOverlap?.lpLegTvlUsd).toBeCloseTo(9_827_744.887, 2);
    // v7.2: 15% LUSD against 85% 3Crv is spare exit depth for LUSD, not imbalance.
    expect(addressEntry?.balanceRatio).toBeCloseTo(0.17, 2);
    expect(addressEntry?.balanceRatioById).toEqual({ "lusd-liquity": 1 });
    expect(curvePoolMap.get(fingerprint)).toBe(addressEntry);
    expect(curvePoolCandidatesByFingerprint.get(fingerprint)).toEqual([addressEntry]);
    expect(buildCurveCompositeMeasuredExecutionTarget({
      curveData: addressEntry,
      chain: "ethereum",
      stablecoinId: "lusd-liquity",
      chainAddressToId: new Map([
        [`ethereum:${LUSD}`, "lusd-liquity"],
        ["ethereum:0x6b175474e89094c44da98b954eedeac495271d0f", "dai-makerdao"],
        ["ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc-circle"],
        ["ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt-tether"],
      ]),
      stablecoinPriceById: new Map([["lusd-liquity", 1], ["dai-makerdao", 1], ["usdc-circle", 1], ["usdt-tether", 1]]),
      retainedTvlUsd: 1_700_000,
      capturedAt: 1_788_220_800,
    })).toMatchObject({
      stablecoinId: "lusd-liquity",
      adapterProfileId: "curve-stableswap-ng-metapool-underlying-v1",
      poolId: `ethereum:${CURVE_LUSD_3CRV_METAPOOL_ADDRESS}`,
    });
  });

  it("indexes appended-chain payloads (optimism) for address, fingerprint, and symbol joins", async () => {
    // Shape mirrors the live Curve getPools/all/optimism 3pool response.
    const DAI = "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1";
    const USDC = "0x0b2c639c533813f4aa9d7837caf62653d097ff85";
    const USDT = "0x94b008aa00579c1307b0ef2c499aad98a8ce58e58";
    const optimismPayload = {
      data: {
        poolData: [{
          ...makeApiPool("0x1337BedC9D22ecbe766dF105c9623922A27963EC", [], 92_000),
          name: "Curve.fi DAI/USDC/USDT",
          amplificationCoefficient: "2000",
          assetTypeName: "usd",
          coins: [
            { symbol: "DAI", address: DAI, poolBalance: "31868512011738815990995", usdPrice: 1, decimals: "18" },
            { symbol: "USDC", address: USDC, poolBalance: "30000000000", usdPrice: 1, decimals: "6" },
            { symbol: "USDT", address: USDT, poolBalance: "30000000000", usdPrice: 1, decimals: "6" },
          ],
        }],
      },
    };
    const { curvePoolMap } = await buildCurveLookups([...Array(8).fill(null), optimismPayload], new Map(), new Map(), new Map());

    const byAddress = curvePoolMap.get("optimism:0x1337bedc9d22ecbe766df105c9623922a27963ec");
    expect(byAddress).toBeDefined();
    const fingerprintKey = buildPoolFingerprint("optimism", "curve", [DAI, USDC, USDT]);
    expect(fingerprintKey).not.toBeNull();
    expect(curvePoolMap.get(fingerprintKey!)).toBe(byAddress);
    expect(curvePoolMap.get("optimism:DAI-USDC-USDT")).toBe(byAddress);
  });
});
