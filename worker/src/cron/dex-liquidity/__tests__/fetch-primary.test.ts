import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/circuit-breaker", () => ({ shouldAttemptFetch: vi.fn(async () => true), recordOutcome: vi.fn(async () => {}) }));
vi.mock("../../../lib/fetch-retry", () => ({ fetchJsonWithRetry: vi.fn(async () => ({ response: new Response("{}", { status: 200 }), body: {} })) }));
vi.mock("../../../lib/db-cache", () => ({ setCache: vi.fn(async () => {}), getCache: vi.fn(async () => null) }));
vi.mock("../../../lib/structured-log", () => ({ logWorkerEvent: vi.fn(), logWorkerEventArgs: vi.fn() }));
vi.mock("../../../lib/dl-yield-pools-cache", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../lib/dl-yield-pools-cache")>()), buildDlStablecoinPoolsCache: vi.fn(() => ({})) }));

import { shouldAttemptFetch, recordOutcome } from "../../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { FetchRequestNotStartedError } from "../../../lib/abort";
import { fetchJsonWithRetry } from "../../../lib/fetch-retry";
import { buildDlStablecoinPoolsCache } from "../../../lib/dl-yield-pools-cache";
import type { CurveApiPayload, CurvePool, LlamaPool } from "../types";
import { buildKnownPoolAddresses, buildCurveLookups, fetchDataSources } from "../fetch-primary";
import { attachDefiLlamaCurvePoolIdentities } from "../defillama-curve-identity";
import { logWorkerEvent } from "../../../lib/structured-log";
import { buildPoolFingerprint } from "../../../lib/dex-market-primitives/pool-normalization";
import { buildPoolIdentity } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { CURVE_CHAINS, curvePoolsApiUrl } from "../constants";
import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { CURVE_DOLA_SUSDE_COMPOSITE_POOL_ADDRESS, CURVE_LUSD_3CRV_METAPOOL_ADDRESS, CURVE_NXUSD_COMPOSITE_POOL_ADDRESS, CURVE_USD1_COMPOSITE_POOL_ADDRESS } from "@shared/lib/curve-composite-identities";
import { CURVE_R3_METAPOOL_POLICIES, shouldRetainCurveCompositePoolIdentity } from "@shared/lib/curve-composite-policies";
import { buildCurveCompositeMeasuredExecutionTarget } from "../../measured-execution/curve-composite";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { makeDexRouteHoldFixture } from "../../__tests__/dex-liquidity-persistence.test-support";
import { selectStillFreshDexRouteSetHold } from "../persistence";
import { getDexIdentityReadFailures } from "../orchestrator-metadata";
import { makeApiPool } from "./fetch-primary.test-support";
import { DEFILLAMA_DEX_CAPTURES, DEFILLAMA_DEX_POOL_OLD as poolOld } from "./fixtures/pool-value-captures";
import { getCache, setCache } from "../../../lib/db-cache";

function makeDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => { resolve = r; }), resolve };
}

const hex = (c: string) => `0x${c.repeat(40)}`;
const ETH_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", ETH_USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const US_PAIR = [{ symbol: "USDC", address: "0xusdc" }, { symbol: "USDT", address: "0xusdt" }];
const runCurveLookups = (payloads: Array<CurveApiPayload | null>, sym = new Map(), scoped = new Map(), addr = new Map()) => buildCurveLookups(payloads, sym, scoped, addr);

const FAKE_DL_POOLS = Array.from({ length: 1001 }, (_, i) => ({
  pool: `pool-${i}`, chain: "ethereum", project: "aave-v3", symbol: `USDC-${i}`,
  tvlUsd: 100000, apy: 5, apyBase: 5, apyReward: 0, stablecoin: true, exposure: "single", underlyingTokens: null,
  ...(i === 1000 ? { exposure: "multi", project: "uniswap-v3" } : {}),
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
    if (url.pathname.endsWith("/poolsEnriched")) {
      const body = identities[url.searchParams.get("pool") ?? ""];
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

  it("skips only Curve when Curve and protocol-detail circuits are open", async () => {
    vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => !["curve-liquidity-api", "defillama-protocol-detail"].includes(source));
    const result = await fetchPrimary();
    expect([result?.nonDexProjects, result?.dlYieldsAvailable]).toEqual([new Set(["yearn-finance"]), true]);
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.filter((call) => curveChainFromUrl(String(call[0])) != null)).toHaveLength(0);
  });

  it("caps Curve API fetch concurrency below the DEX job peak", async () => {
    const firstWave = makeDeferred(), release = makeDeferred();
    let active = 0, started = 0, maxActive = 0;
    mockPrimaryFeeds({
      curve: async () => {
        if (++started === 4) firstWave.resolve();
        maxActive = Math.max(maxActive, ++active);
        await release.promise;
        active--;
        return EMPTY_CURVE;
      },
    });
    const pending = fetchPrimary();
    try {
      await firstWave.promise;
      expect([started, active]).toEqual([4, 4]);
      release.resolve();
      expect([await pending !== null, maxActive, active]).toEqual([true, 4, 0]);
    } finally { release.resolve(); await pending; }
  });

  it.each([[], ["ethereum"]])("names the failed Curve chains and retains DL-only data when only %j answers", async (...answered: string[]) => {
    mockPrimaryFeeds({ curve: (chain) => answered.includes(chain) ? EMPTY_CURVE : null });
    const result = await fetchPrimary();
    expect([result!.dlYieldsAvailable, result!.curveFailedChains]).toEqual([true, CURVE_CHAINS.filter((chain) => !answered.includes(chain))]);
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), "curve-liquidity-api", false);
  });

  it("keeps independent sources eligible when both DL and Curve fail", async () => {
    vi.mocked(fetchJsonWithRetry).mockResolvedValue(null);
    expect(await fetchPrimary()).toMatchObject({ pools: [], dlYieldsAvailable: false });
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), "defillama-yields", false, { fence: { kind: "closed-era" } });
  });

  it.each<[string, () => unknown]>([
    ["http-503", () => null],
    ["timeout", () => { throw new DOMException("fetch timed out after 30000ms", "TimeoutError"); }],
    ["body-over-cap", () => { throw Object.assign(new Error("too large"), { name: "ResponseBodyTooLargeError" }); }],
    ["error:TypeError", () => { throw new TypeError("https://api.llama.fi/protocols refused"); }],
    ["invalid-payload", () => ({ protocols: [] })],
    ["no-active-dex-projects", () => []],
  ])("names a failed Protocols read as %s without accepting it", async (reason, answer) => {
    const feeds = vi.mocked(fetchJsonWithRetry).getMockImplementation()!;
    vi.mocked(fetchJsonWithRetry).mockImplementation(async (url, opts, retries, options) => {
      if (!url.includes("api.llama.fi/protocols")) return feeds(url, opts, retries, options);
      options?.onResponse?.(new Response("", { status: 503 }));
      const body = answer();
      return body === null ? null : { response: new Response(""), body };
    });
    expect(await fetchPrimary()).toMatchObject({ dlProtocolsAvailable: false, dlProtocolsFailureReason: reason, protocolTvlCaps: new Map() });
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_PROTOCOLS, false);
  });

  it("names an open Protocols circuit, gives a loaded index no reason and rethrows the caller's abort", async () => {
    vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => source !== CIRCUIT_SOURCE.DL_PROTOCOLS);
    expect(await fetchPrimary()).toMatchObject({ dlProtocolsAvailable: false, dlProtocolsFailureReason: "circuit-open" });
    vi.mocked(shouldAttemptFetch).mockResolvedValue(true);
    mockPrimaryFeeds({ protocols: [{ slug: "curve-dex", category: "Dexs" }] });
    expect(await fetchPrimary()).not.toHaveProperty("dlProtocolsFailureReason");
    vi.mocked(fetchJsonWithRetry).mockRejectedValue(new DOMException("aborted", "AbortError"));
    await expect(fetchDataSources(null, makeNoopD1(), PRIMARY_POOL_LOOKUPS, AbortSignal.abort())).rejects.toThrow("aborted");
  });

  it("compacts raw yields before Curve while preserving raw cache, fallback, and count semantics", async () => {
    const t = hex("1");
    const mk = (o: Partial<LlamaPool>): LlamaPool => ({ ...FAKE_DL_POOLS[0], pool: "untracked", chain: "ethereum", project: "untracked-project", symbol: "UNKNOWN-QUOTE", volumeUsd1d: 10_000, volumeUsd7d: 70_000, stablecoin: false, underlyingTokens: [hex("2")], apyBase: null, apyReward: null, apy: 0, sigma: 0, exposure: "single", count: 20, ...o });
    const tracked = mk({ pool: "tracked", project: "tracked-project", exposure: "multi", underlyingTokens: [t, hex("3")] });
    const raw = [tracked, mk({ pool: "yield-cache-only", stablecoin: true }), mk({ pool: "fallback-only", project: "fallback-only-project", exposure: "multi" }), { ...mk({ pool: "symbol-less", stablecoin: true }), symbol: undefined } as unknown as LlamaPool, ...Array.from({ length: 997 }, (_, i) => mk({ pool: `untracked-${i}` }))];
    const m = new Map([[`ethereum:${t}`, "tracked-coin"]]), spy = vi.spyOn(m, "get");
    mockPrimaryFeeds({ yieldsBody: { data: raw }, curve: () => (expect(spy).toHaveBeenCalled(), EMPTY_CURVE) });
    const res = await fetchPrimary({ chainAddressToId: m, symbolToChainScopedIds: new Map() });
    expect([res?.rawPoolCount, res?.pools, res?.dexProjects.has("fallback-only-project")]).toEqual([1_001, [tracked], true]);
    expect(vi.mocked(buildDlStablecoinPoolsCache)).toHaveBeenCalledWith([expect.objectContaining({ pool: "yield-cache-only" }), expect.objectContaining({ pool: "symbol-less", symbol: undefined })]);
  });

  it.each([["available", []], ["unavailable", null], ["malformed", { protocols: [] }]] as const)("normalizes the reviewed EURW alias without changing yields when protocols is %s", async (_name, protocols) => {
    const t0 = "0x1111b3ded9f1fe1801ad4ebef8e2788183a24111", t1 = "0x754704bc059f8c67012fed69bc8a327a5aafb603";
    const eurwPool = "0xe153201e40f50ebc9da7be3aa9c419f185c97f44";
    const row = { ...FAKE_DL_POOLS[0], pool: "c57840e5-a0e1-5b7c-9627-3afbfbd33bcd", chain: "Monad", project: "uniswap-v3",
      symbol: "EURW-USDC", exposure: "multi", underlyingTokens: [t0, t1], poolMeta: "0.01%" };
    mockPrimaryFeeds({ yieldsBody: { data: [row, ...FAKE_DL_POOLS] }, protocols });
    const result = await fetchPrimary({ chainAddressToId: new Map([[`monad:${t0}`, "eurw-newrails"], [`monad:${t1}`, "usdc-circle"]]), symbolToChainScopedIds: new Map() });
    expect(result?.pools).toEqual([expect.objectContaining({ pool: eurwPool, tvlUsd: 100_000, poolMeta: "0.01%" })]);
    expect(result?.dlYieldsAvailable).toBe(true);
    expect(recordOutcome).not.toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, false, { fence: { kind: "closed-era" } });
    if (protocols === null || !Array.isArray(protocols)) expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), "defillama-protocols", false);
    expect(vi.mocked(buildDlStablecoinPoolsCache)).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ pool: "pool-0", tvlUsd: 100_000 })]));
    expect(vi.mocked(buildDlStablecoinPoolsCache)).not.toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ pool: eurwPool })]));
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.some(([u]) => /pools(Enriched|Pro)/.test(String(u)))).toBe(false);
  });

  it("names every DEX project's pools via poolsEnriched, drops Fables stakes and remembers names across failures", async () => {
    const { ray, orca, fables, v4 } = DEFILLAMA_DEX_CAPTURES;
    const lending = { ...ray, pool: "lending-row", project: "kamino-lend", tvlUsd: 1e6 };
    const feeds = () => ({
      yieldsBody: { data: [...[ray, fables, orca, v4, lending].map((row) => ({ ...FAKE_DL_POOLS[0], ...row, exposure: "multi" })), ...FAKE_DL_POOLS] },
      protocols: ["raydium-amm", "fables", "orca-dex", "uniswap-v4"].map((slug) => ({ slug, category: "Dexs" })),
    });
    mockPrimaryFeeds({ ...feeds(), identities: {
      [ray.pool]: { data: [{ ...ray, pool_old: poolOld.ray, tvlUsd: 1 }] },
      [v4.pool]: { data: [{ ...v4, pool_old: `${poolOld.v4}-ethereum-uniswap-v4`, tvlUsd: 1 }] },
    } });
    const lookups = { symbolToChainScopedIds: new Map(), chainAddressToId: new Map([
      [`solana:${ray.underlyingTokens[1]}`, "usdc-circle"], [`robinhood:${fables.underlyingTokens[1]}`, "usdg-paxos"], [`ethereum:${v4.underlyingTokens[0]}`, "pyusd-paypal"],
    ]) };
    const hits = () => vi.mocked(fetchJsonWithRetry).mock.calls.filter(([u]) => String(u).includes("poolsEnriched"));
    vi.mocked(getCache).mockResolvedValueOnce({ value: '{"unlisted":"pool"}', updatedAt: 1 });
    const result = await fetchPrimary(lookups);
    expect([result!.pools.map((p) => [p.pool, p.tvlUsd]), result!.poolIdentityFailedProjects])
      .toEqual([[[poolOld.ray, 5_333_055], [orca.pool, 14_984_128], [poolOld.v4, 100_125_999], ["lending-row", 1e6]], ["orca-dex"]]);
    expect(vi.mocked(buildDlStablecoinPoolsCache)).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ pool: "pool-0" })]));
    expect(hits().map(([u, , r, o]) => [new URL(String(u)).searchParams.get("pool"), r, o]))
      .toEqual([v4.pool, orca.pool, ray.pool].map((u) => [u, 0, expect.objectContaining({ timeoutMs: 10_000, maxResponseBytes: 64 * 1024, deadlineMs: expect.any(Number) })]));

    const saved = () => vi.mocked(setCache).mock.calls.filter(([, k]) => k === "dex-defillama-pool-identities").map(([, , v]) => v);
    vi.spyOn(Date, "now").mockReturnValue(2 * 3_600_000);
    vi.mocked(getCache).mockResolvedValueOnce({ value: saved()[0]!, updatedAt: 1 });
    vi.mocked(fetchJsonWithRetry).mockClear();
    mockPrimaryFeeds({ ...feeds(), identities: {} });
    const outage = await fetchPrimary(lookups);
    expect([outage!.pools, outage!.poolIdentityFailedProjects, hits().some(([u]) => String(u).includes(ray.pool) || String(u).includes(v4.pool)), saved()])
      .toEqual([result!.pools, ["orca-dex"], false, [expect.stringContaining('"unlisted"')]]);

    const refreshedRay = `${poolOld.ray.slice(0, -1)}9`;
    vi.spyOn(Date, "now").mockReturnValue([ray.pool, v4.pool].sort().indexOf(ray.pool) * 3_600_000);
    vi.mocked(getCache).mockResolvedValueOnce({ value: saved()[0]!, updatedAt: 1 });
    vi.mocked(fetchJsonWithRetry).mockClear();
    mockPrimaryFeeds({ ...feeds(), identities: { [ray.pool]: { data: [{ ...ray, pool_old: refreshedRay, tvlUsd: 1 }] } } });
    const rotated = await fetchPrimary(lookups);
    expect([hits().some(([u]) => String(u).includes(ray.pool)), rotated!.pools[0]!.pool, saved().at(-1)]).toEqual([true, refreshedRay, expect.stringContaining(refreshedRay)]);
  });

  it("attaches Curve poolsEnriched identities with D1 caching and reports ok/partial/unavailable", async () => {
    const E = "Ethereum", t = "12345678".split("").map(hex), a = hex("a"), b = hex("b"), c = hex("c"), t2 = t.slice(0, 2), t3 = [t[0]!, t[2]!];
    const CK = "dex-defillama-curve-identities", lk = { chainAddressToId: new Map([[`ethereum:${t[0]!}`, "usdc-circle"], ["stellar:USDC", "usdc-circle"]]), symbolToChainScopedIds: new Map() };
    const mk = (pool: string, underlyingTokens = t2, chain = E, tvlUsd = 1e5): LlamaPool => ({ ...FAKE_DL_POOLS[0], pool, chain, project: "curve-dex", symbol: "A-B", exposure: "multi", underlyingTokens, tvlUsd, volumeUsd1d: null, volumeUsd7d: null, sigma: 0, count: 1 });
    const pr = (pool: string, pool_old: string, underlyingTokens = t2, chain = E, poolTokenAddress?: unknown) => ({ pool, chain, project: "curve-dex", pool_old, underlyingTokens, poolTokenAddress });
    const ps = [mk("u2"), mk("u8", t, "Gnosis"), mk("ub"), mk("ud"), mk("i1"), mk("i2", t3)], att = attachDefiLlamaCurvePoolIdentities;
    expect([att(ps, { data: [pr("u2", `${a}-ethereum`, [t[1]!, t[0]!], E, a), pr("u8", `${b}-xdai`, t, "Gnosis"), pr("ub", `${hex("f")}-ethereum`, t2, E, b), pr("ud", `${hex("d")}-ethereum`), pr("ud", `${hex("e")}-ethereum`), pr("i1", `${c}-ethereum`), pr("i2", `${c}-ethereum`, t3)] }), ...ps.map((p) => p.pool)]).toEqual([2, a, b, "ub", "ud", "i1", "i2"]);
    expect([att([ps[2]!], null), att([ps[2]!], { data: Array(2001).fill({}) }), ...[123, false, {}, ["bad"], ""].map((v) => att([mk("ub")], { data: [pr("ub", `${a}-ethereum`, t2, E, v)] }))]).toEqual([0, 0, 0, 0, 0, 0, 0]);
    for (const [st, n] of [["ok", 2], ["partial", 1], ["unavailable", 0]] as const) {
      const r1 = mk("u1", t2, E, 123456), r2 = mk("u2", t3, E, 5e4);
      mockPrimaryFeeds({ yieldsBody: { data: [r1, r2, mk("stellar", ["USDC", "USDT0"], "Stellar"), ...FAKE_DL_POOLS] }, identities: { ...(n >= 1 ? { u1: { data: [{ ...r1, pool_old: `${a}-ethereum`, tvlUsd: 1 }] } } : {}), ...(n >= 2 ? { u2: { data: [{ ...r2, pool_old: `${b}-ethereum`, tvlUsd: 2 }] } } : {}) } });
      const r = await fetchPrimary(lk);
      expect(r!.curveIdentityAttachment).toEqual({ failedFetchCount: 2 - n, curvePoolCount: 2, attachedPoolCount: n, unmatchedPoolCount: 2 - n, status: st, unsupportedChain: 1 });
      expect(r!.pools.map((p) => [p.pool, p.tvlUsd])).toEqual([[n ? a : "u1", 123456], [n > 1 ? b : "u2", 5e4], ["stellar", 1e5]]);
      expect(vi.mocked(buildDlStablecoinPoolsCache)).not.toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ pool: a })]));
    }
    const cSaved = () => vi.mocked(setCache).mock.calls.filter(([, k]) => k === CK).map(([, , v]) => v);
    const mockCK = (v: string, updatedAt = 1) => vi.mocked(getCache).mockImplementation(async (_d, k) => k === CK ? { value: v, updatedAt } : null);
    expect(cSaved().at(-1)).toContain(a);
    vi.spyOn(Date, "now").mockReturnValue(2 * 3_600_000);
    mockCK(cSaved()[0]!);
    vi.mocked(fetchJsonWithRetry).mockClear();
    const c3 = mk("u3", t3, E, 4e4), rows = [mk("u1", t2, E, 123456), mk("u2", t3, E, 5e4), c3];
    mockPrimaryFeeds({ yieldsBody: { data: [...rows, ...FAKE_DL_POOLS] }, identities: { u3: { data: [{ ...c3, pool_old: `${b}-ethereum` }] } } });
    const cachedRun = await fetchPrimary(lk);
    expect([vi.mocked(fetchJsonWithRetry).mock.calls.filter(([u]) => String(u).includes("poolsEnriched")).map(([u]) => new URL(String(u)).searchParams.get("pool")), cachedRun!.curveIdentityAttachment!.status, cachedRun!.pools.map((p) => p.pool)]).toEqual([["u3"], "partial", [a, "u2", "u3"]]);
    const postCol = cSaved().at(-1)!;
    expect(postCol).not.toContain('"u2"');
    mockCK(postCol, 2);
    mockPrimaryFeeds({ yieldsBody: { data: [...rows, ...FAKE_DL_POOLS] }, identities: {} });
    expect((await fetchPrimary(lk))!.pools.map((p) => p.pool)).toEqual([a, "u2", "u3"]);
  });

  it("enforces injectivity, cache binding, malformed/empty retention, rotation, caps, 429 and deadline", async () => {
    const { ray } = DEFILLAMA_DEX_CAPTURES, t = [hex("1"), hex("2")], a = hex("a");
    const rTok = `${ray.underlyingTokens[1]}|${ray.underlyingTokens[0]}`, prots = ["raydium-amm", "pancakeswap-amm", "uniswap-v3", "curve-dex"].map((slug) => ({ slug, category: "Dexs" }));
    const lk = { symbolToChainScopedIds: new Map(), chainAddressToId: new Map([[`ethereum:${t[0]}`, "usdc-circle"], [`solana:${ray.underlyingTokens[1]}`, "usdc-circle"], [`bsc:${t[0]}`, "usdc-circle"]]) };
    const mkN = (pool: string, o: Partial<LlamaPool> = {}) => ({ ...FAKE_DL_POOLS[0], ...ray, pool, exposure: "multi", ...o });
    const mkC = (pool: string, tvlUsd = 1e5) => ({ ...FAKE_DL_POOLS[0], pool, chain: "Ethereum", project: "curve-dex", symbol: "A-B", exposure: "multi", underlyingTokens: t, tvlUsd });
    const ent = (id: string, o: Record<string, unknown> = {}) => ({ id, project: "raydium-amm", chain: "solana", tokens: rTok, updatedAt: 1, ...o });
    const f = vi.mocked(fetchJsonWithRetry), PK = "dex-defillama-pool-identities", CK = "dex-defillama-curve-identities";
    const hits = () => f.mock.calls.filter(([u]) => String(u).includes("poolsEnriched")).map(([u]) => new URL(String(u)).searchParams.get("pool")!);
    const setC = (m: Record<string, unknown>) => vi.mocked(getCache).mockImplementation(async (_d, k) => m[k] ? { value: typeof m[k] === "string" ? m[k] as string : JSON.stringify(m[k]), updatedAt: 1 } : null);
    const saved = (k = PK) => vi.mocked(setCache).mock.calls.filter(([, key]) => key === k).at(-1)![2]!;
    const feed = (rows: unknown[], identities: Record<string, unknown> = {}) => mockPrimaryFeeds({ yieldsBody: { data: [...rows, ...FAKE_DL_POOLS] }, protocols: prots, identities });
    const ids = async () => (await fetchPrimary(lk))!.pools.map((p) => p.pool);
    const ev = (event: string, m: Record<string, unknown>) => expect(vi.mocked(logWorkerEvent)).toHaveBeenCalledWith(expect.objectContaining({ event, metadata: expect.objectContaining(m) }));
    const aR = mkN("ua"), bR = mkN("ub"), farm = mkN("uf", { project: "pancakeswap-amm", chain: "BSC", underlyingTokens: t }), leg = mkN("ul"), stale = mkN("us", { underlyingTokens: [ray.underlyingTokens[1]!, "OtherMint1111111111111111111111111111111111"] });
    vi.spyOn(Date, "now").mockReturnValue(0);
    setC({ [PK]: { ua: ent(poolOld.ray), uf: { id: hex("9"), project: "pancakeswap-amm", chain: "bsc", tokens: t.join("|"), updatedAt: 1 }, ul: "BareMint1111111111111111111111111111111111", us: ent("StaleMint111111111111111111111111111111111") } });
    feed([aR, bR, farm, leg, stale], { ub: { data: [{ ...bR, pool_old: poolOld.ray }] } });
    expect([await ids(), ["ua", "ub", "uf"].map((k) => k in JSON.parse(saved()))]).toEqual([["ua", "ub", "uf", "ul", "us"], [false, false, false]]);
    expect(hits()).toEqual(expect.arrayContaining(["ua", "ub", "ul", "us"]));
    setC({ [PK]: { ua: ent(poolOld.ray), ub: ent(poolOld.ray) } });
    feed([mkN("ua"), mkN("ub")]);
    const collision = await fetchPrimary(lk);
    expect([collision!.pools.map((p) => p.pool), collision!.poolIdentity!.collision]).toEqual([["ua", "ub"], 2]);
    setC({ [CK]: { c1: { poolAddress: a, chain: "ethereum", tokens: t.join(":") } }, [PK]: { n1: ent(poolOld.ray) } });
    const bad = mkN("nb");
    feed([mkC("c1"), mkN("n1"), bad], { c1: { data: [{ pool: "c1" }] }, n1: { data: [{ pool: "n1" }] }, nb: { data: [{ ...bad, pool_old: "opaque" }] } });
    expect(await ids()).toEqual([a, poolOld.ray, "nb"]);
    const neg = saved();
    expect(JSON.parse(neg)).toMatchObject({ n1: { id: poolOld.ray }, nb: { id: null, project: "raydium-amm", chain: "solana", tokens: rTok } });
    setC({ [PK]: neg });
    f.mockClear();
    feed([mkN("n1"), mkN("nb")], { n1: { data: [] } });
    const malformed = await fetchPrimary(lk);
    expect([malformed!.pools.map((p) => p.pool), hits(), malformed!.poolIdentity!.malformed]).toEqual([[poolOld.ray, "nb"], ["n1"], 1]);
    const many = Array.from({ length: 220 }, (_, i) => mkN(`u${String(i).padStart(3, "0")}`, { tvlUsd: 5e5 - i }));
    const cIds = Array.from({ length: 100 }, (_, i) => `k${String(i).padStart(2, "0")}`), cMap = Object.fromEntries(cIds.map((k, i) => [k, ent(`1${String(i).padStart(2, "0")}${poolOld.ray.slice(3)}`, { updatedAt: 0 })]));
    const runCap = async (hr: number) => {
      vi.spyOn(Date, "now").mockReturnValue(hr * 3_600_000);
      setC({ [PK]: cMap }); f.mockClear();
      const rows = [...many, ...cIds.map((k) => mkN(k, { tvlUsd: 1e4 }))];
      feed(rows, Object.fromEntries(rows.map((row) => [row.pool, { data: [{ ...row, pool_old: "opaque" }] }])));
      expect(await fetchPrimary(lk)).toMatchObject({ poolIdentityFailedProjects: [], poolIdentity: { deferred: 24, deferredProjects: 1, transport: 0, malformed: 0 } });
      return hits();
    };
    const h0 = await runCap(0), h1 = await runCap(1);
    expect([h0.length, h1.length, h0.slice(0, 12).filter((u) => u.startsWith("k")), h1.slice(0, 12).filter((u) => u.startsWith("k")), h0.slice(0, 12).some((u) => u >= "u172"), h0.slice(0, 52).join(",") === h1.slice(0, 52).join(",")]).toEqual([200, 200, ["k00", "k01", "k02", "k03"], ["k04", "k05", "k06", "k07"], true, false]);
    vi.spyOn(Date, "now").mockReturnValue(0); setC({}); f.mockClear();
    feed([...Array.from({ length: 295 }, (_, i) => mkC(`c${i}`)), ...Array.from({ length: 10 }, (_, i) => mkN(`x${i}`))]);
    const limited = await fetchPrimary(lk);
    expect([hits().length, limited!.poolIdentity]).toEqual([300, expect.objectContaining({ deferred: 5, deferredProjects: 1, transport: 300 })]);
    const { candidate, nowSec, previousObservation: prev, coverage } = makeDexRouteHoldFixture();
    for (const protocol of ["uniswap-v3", "curve"]) {
      const curve = protocol === "curve", rows = Array.from({ length: curve ? 301 : 2 }, (_, i) => ({ ...mkC(`p${i}`), project: curve ? "curve-dex" : protocol }));
      feed(rows, Object.fromEntries(rows.map((row, i) => [row.pool, { data: [{ ...row, pool_old: curve ? `0x${String(i + 1).padStart(40, "0")}-ethereum` : a }] }])));
      const src = (await fetchPrimary(lk))!, upstreamReadFailures = getDexIdentityReadFailures(src);
      expect(src.poolIdentity).toMatchObject({ collision: curve ? 0 : 2, deferred: curve ? 1 : 0, transport: 0, malformed: 0 });
      if (curve) expect(src.curveIdentityAttachment).toMatchObject({ status: "partial", attachedPoolCount: 300, failedFetchCount: 0 });
      const raw = JSON.stringify({ exitRouteAdmissionPolicyVersion: 1, exitRouteObservations: [{ ...prev, scope: { ...prev.scope, protocol } }], exitRouteObservationCoverage: coverage });
      const hold = (failures: string[]) => selectStillFreshDexRouteSetHold(candidate, raw, nowSec, undefined, { stablecoinId: "usdt-tether", rejectedAssetIds: new Set(), upstreamReadFailures: failures });
      expect(hold(upstreamReadFailures)).toBeNull();
      expect(hold([curve ? "defillama-curve-identities" : "defillama-pool-identities:uniswap-v3"])).toMatchObject({ previousBestCapacityUsd: 24_600_000, candidateBestCapacityUsd: 1_000 });
    }
    const mockRaw = (rows: unknown[], onEnriched: (opts?: Parameters<typeof fetchJsonWithRetry>[3]) => unknown) => {
      f.mockClear();
      f.mockImplementation(async (input, _i, _r, opts) => {
        const u = new URL(input);
        if (u.pathname.endsWith("/poolsEnriched")) return onEnriched(opts) as never;
        return { response: new Response(""), body: u.hostname === "yields.llama.fi" ? { data: [...rows, ...FAKE_DL_POOLS] } : u.href.includes("/protocols") ? prots : EMPTY_CURVE };
      });
    };
    const errors = [new TypeError("reset"), new DOMException("deadline", "TimeoutError"), new SyntaxError(), { name: "ResponseBodyTooLargeError" }];
    mockRaw(errors.map((_, i) => mkN(`e${i}`)), (o) => { o?.onResponse?.(new Response()); if (o?.throwOnFinalNetworkError) throw errors.shift(); return null; });
    expect((await fetchPrimary(lk))!.poolIdentity).toMatchObject({ transport: 2, malformed: 2 });
    const caller = new AbortController();
    mockRaw([mkN("abort")], () => { caller.abort(new Error("caller stopped")); throw new TypeError("reset"); });
    await expect(fetchDataSources(null, makeNoopD1(), lk, caller.signal)).rejects.toThrow("caller stopped");
    setC({ [CK]: { warm: { poolAddress: a, chain: "ethereum", tokens: t.join(":") } } });
    for (const status of [402, 410]) {
      mockRaw([mkC("warm"), mkN("nc")], (o) => { o?.onResponse?.(new Response(null, { status })); return null; });
      expect(await fetchPrimary(lk)).toMatchObject({ curveIdentityAttachment: { status: "ok" }, poolIdentityFailedProjects: [], poolIdentity: { refusal: 1, rateLimitedStatus: status, deferred: 1 } });
    }
    mockRaw([...Array.from({ length: 10 }, (_, i) => mkC(`r${i}`)), mkN("nc")], (o) => { const res = new Response("", { status: 429 }); o?.onResponse?.(res); return { response: res, body: null }; });
    const rl = await fetchPrimary(lk), rlHits = hits();
    expect([rlHits.includes("nc"), rlHits.length <= 4, rl!.poolIdentityFailedProjects]).toEqual([false, true, []]);
    expect(rl!.poolIdentity).toMatchObject({ rateLimitedStatus: 429, refusal: rlHits.length, deferred: 11 - rlHits.length, transport: 0 });
    ev("defillama-curve-identities", { fetchedCount: rlHits.length, skippedFetchCount: 10 - rlHits.length, rateLimitedStatus: 429 });
    let nowMs = 1_000_000; const timeouts: number[] = [];
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    mockRaw([mkN("d1"), mkN("d2")], (o) => { timeouts.push(o?.timeoutMs ?? 0); if (timeouts.length === 1) { nowMs += 26_000; return null; } throw new FetchRequestNotStartedError("deadline-exceeded", 0); });
    expect([(await fetchPrimary(lk))!.poolIdentityFailedProjects, timeouts.some((ms) => ms <= 4_000)]).toEqual([["raydium-amm"], true]);
    ev("defillama-pool-identities", { fetchedCount: 1, skippedFetchCount: 1 });
  });

  it("rotates refresh and tail order across deadline-clipped runs until all are visited", async () => {
    const { ray } = DEFILLAMA_DEX_CAPTURES, rTok = `${ray.underlyingTokens[1]}|${ray.underlyingTokens[0]}`, ct = [hex("1"), hex("2")];
    const lk = { symbolToChainScopedIds: new Map(), chainAddressToId: new Map([[`solana:${ray.underlyingTokens[1]}`, "usdc-circle"], [`ethereum:${ct[0]}`, "usdc-circle"]]) };
    const mk = (pool: string, tvlUsd: number) => ({ ...FAKE_DL_POOLS[0], ...ray, pool, exposure: "multi", tvlUsd });
    const mkC = (pool: string) => ({ ...FAKE_DL_POOLS[0], pool, chain: "Ethereum", project: "curve-dex", symbol: "A-B", exposure: "multi", underlyingTokens: ct, tvlUsd: 1e5 });
    const run = async (cN: number, uN: number, hrs: number, clip: number, curveN = 0) => {
      const cIds = Array.from({ length: cN }, (_, i) => `k${String(i).padStart(2, "0")}`), uIds = Array.from({ length: uN }, (_, i) => `u${String(i).padStart(3, "0")}`);
      const rows = [...Array.from({ length: curveN }, (_, i) => mkC(`c${i}`)), ...uIds.map((u, i) => mk(u, 5e5 - i)), ...cIds.map((k) => mk(k, 1e4)), ...FAKE_DL_POOLS];
      const cv = JSON.stringify(Object.fromEntries(cIds.map((k, i) => [k, { id: `1${String(i).padStart(2, "0")}${poolOld.ray.slice(3)}`, project: "raydium-amm", chain: "solana", tokens: rTok, updatedAt: 0 }])));
      vi.mocked(getCache).mockImplementation(async (_d, k) => k === "dex-defillama-pool-identities" ? { value: cv, updatedAt: 1 } : null);
      let nowMs = 0, n = 0; const seen = new Set<string>();
      vi.spyOn(Date, "now").mockImplementation(() => nowMs);
      vi.mocked(fetchJsonWithRetry).mockImplementation(async (input) => {
        const u = new URL(input);
        if (u.pathname.endsWith("/poolsEnriched")) { const id = u.searchParams.get("pool")!; if (!id.startsWith("c")) { seen.add(id); if (++n >= clip && clip > 0) nowMs += 31_000; } return null; }
        return { response: new Response(""), body: u.hostname === "yields.llama.fi" ? { data: rows.map((r) => ({ ...r })) } : u.href.includes("/protocols") ? [{ slug: "raydium-amm", category: "Dexs" }] : EMPTY_CURVE };
      });
      const perHr: number[] = [];
      for (let hr = 0; hr < hrs; hr++) { nowMs = hr * 3_600_000; n = 0; await fetchPrimary(lk); perHr.push(n); }
      return { cIds, uIds, seen, perHr };
    };
    const r1 = await run(48, 222, 48, 2), r2 = await run(1, 224, 49, 2), r3 = await run(1, 5, 3, 0, 296), r4 = await run(1, 5, 3, 2, 296);
    expect([
      [...r1.cIds, ...r1.uIds.slice(174)].every((id) => r1.seen.has(id)), r1.seen.size,
      [...r2.cIds, ...r2.uIds.slice(175)].every((id) => r2.seen.has(id)), (await run(1, 224, 2, 0)).perHr,
      [...r3.cIds, ...r3.uIds].every((id) => r3.seen.has(id)), r3.perHr,
      [...r4.cIds, ...r4.uIds.slice(2)].every((id) => r4.seen.has(id)),
    ]).toEqual([true, 96, true, [200, 200], true, [4, 4, 4], true]);
  });

  it.each([402, 410, "transport", "disabled"] as const)("isolates %s, skips identity reads and preserves the last cache", async (failure) => {
    vi.mocked(fetchJsonWithRetry).mockImplementation(async (input, _options, _attempts, opts) => {
      const url = new URL(input);
      if (url.hostname === "yields.llama.fi") {
        if (typeof failure !== "number") throw new Error("transport");
        opts?.onResponse?.(new Response(null, { status: failure }));
        return null;
      }
      return { response: new Response(), body: url.pathname === "/protocols" ? [{ slug: "curve", category: "Dexs" }] : EMPTY_CURVE };
    });
    const result = await fetchDataSources(null, makeNoopD1(), PRIMARY_POOL_LOOKUPS, undefined, failure === "disabled");
    expect(result).toMatchObject({ dlProtocolsAvailable: true, dlYieldsAvailable: false, pools: [], curveFailedChains: [] });
    expect(result.curveIdentityAttachment).toBeUndefined();
    const urls = vi.mocked(fetchJsonWithRetry).mock.calls.map(([url]) => new URL(url));
    expect(urls.filter((url) => url.hostname === "yields.llama.fi").map((url) => url.pathname))
      .toEqual(failure === "disabled" ? [] : ["/pools"]);
    expect(vi.mocked(setCache).mock.calls.some(([, key]) => key === "dl-stablecoin-pools")).toBe(false);
    expect(getCache).not.toHaveBeenCalled();
    if (typeof failure === "number") {
      expect(result.dlYieldsFailureReason).toBe(`http-${failure}`);
      expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, false,
        { openImmediately: true, cooldownSec: 86_400, fence: { kind: "closed-era" } });
    }
  });

  it("propagates cancellation during the Yields request without caching or charging the breaker", async () => {
    const controller = new AbortController();
    vi.mocked(fetchJsonWithRetry).mockImplementation(async (input) => {
      if (new URL(input).hostname === "yields.llama.fi") {
        controller.abort(new Error("stop stage"));
        throw new TypeError("interrupted");
      }
      return null;
    });
    await expect(fetchDataSources(null, makeNoopD1(), PRIMARY_POOL_LOOKUPS, controller.signal)).rejects.toThrow("stop stage");
    expect(recordOutcome).not.toHaveBeenCalled();
    expect(setCache).not.toHaveBeenCalled();
  });

  it.each(["null TVL", "untracked", "single exposure", "invalid volume", "below floor"])(
    "withholds full mode and the cache on 1,000 identity-valid rows with %s", async (failure) => {
      const data = FAKE_DL_POOLS.slice(0, 1_000).map((row) => ({
        ...row, exposure: failure === "single exposure" ? "single" : "multi",
        symbol: failure === "untracked" ? "ETH-BTC" : "USDC-USDT",
        tvlUsd: failure === "null TVL" ? null : failure === "below floor" ? 10 : 100_000,
        volumeUsd1d: failure === "invalid volume" ? -1 : 1,
      }));
      mockPrimaryFeeds({ yieldsBody: { data } });
      expect(await fetchPrimary()).toMatchObject({ pools: [], dlYieldsAvailable: false });
      expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, false, { fence: { kind: "closed-era" } });
      expect(setCache).not.toHaveBeenCalledWith(expect.anything(), "dl-stablecoin-pools", expect.anything(), expect.anything());
    },
  );

  it.each(["nulls", "duplicates", "invalid volumes"])("withholds the cache and full mode when a tracked DEX row is padded with %s", async (kind) => {
    const dex = FAKE_DL_POOLS.at(-1)!;
    const padding = Array.from({ length: 999 }, (_, i) => kind === "nulls" ? null
      : kind === "duplicates" ? { ...dex } : { ...FAKE_DL_POOLS[i], volumeUsd1d: -1 });
    mockPrimaryFeeds({ yieldsBody: { data: [dex, ...padding] } });
    expect(await fetchPrimary()).toMatchObject({
      dlYieldsAvailable: false, pools: [], rawPoolCount: 0, poolRejections: [], dlYieldsFailureReason: "short-payload",
    });
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, false, expect.anything());
    expect(setCache).not.toHaveBeenCalledWith(expect.anything(), "dl-stablecoin-pools", expect.anything(), expect.anything());
  });

  it.each(["nulls", "duplicates"])("keeps a good cache when one Yield row and one DEX row are padded with %s", async (kind) => {
    const yieldRow = FAKE_DL_POOLS[0]!;
    const data = [yieldRow, FAKE_DL_POOLS.at(-1), ...Array(998).fill(kind === "nulls" ? null : yieldRow)];
    mockPrimaryFeeds({ yieldsBody: { data } });
    expect(await fetchPrimary()).toMatchObject({ dlYieldsAvailable: false, pools: [] });
    expect(buildDlStablecoinPoolsCache).not.toHaveBeenCalled();
  });

  it.each([{ tvlUsd: 200_000 }, { volumeUsd1d: 50_000 }])("quarantines the only DEX pool before breaker success and cache write (%j)", async (change) => {
    const dex = FAKE_DL_POOLS.at(-1)!;
    const data = [...FAKE_DL_POOLS, { ...dex, ...change }];
    mockPrimaryFeeds({ yieldsBody: { data }, protocols: [{ category: "Dexs", slug: dex.project }] });
    expect(await fetchPrimary()).toMatchObject({
      pools: [], dlYieldsAvailable: false, dlProtocolsAvailable: true, dlYieldsFailureReason: "no-usable-tracked-pools",
      rawPoolCount: 0, poolRejections: [],
    });
    expect(vi.mocked(recordOutcome).mock.calls.filter(([, key]) => key === CIRCUIT_SOURCE.DL_YIELDS)
      .map(([, , ok]) => ok)).toEqual([false]);
    expect(buildDlStablecoinPoolsCache).not.toHaveBeenCalled();
    expect(getCache).not.toHaveBeenCalled();
  });

  it("discards tracked rejections if settling an otherwise usable Yields payload fails", async () => {
    const invalid = { ...FAKE_DL_POOLS.at(-1)!, pool: "bad-volume", volumeUsd1d: -1 };
    mockPrimaryFeeds({ yieldsBody: { data: [...FAKE_DL_POOLS, invalid] } });
    vi.mocked(recordOutcome).mockRejectedValueOnce(new Error("settlement failed"));
    expect(await fetchPrimary()).toMatchObject({
      dlYieldsAvailable: false, dlYieldsFailureReason: "error:Error", pools: [], rawPoolCount: 0, poolRejections: [],
    });
    expect(buildDlStablecoinPoolsCache).not.toHaveBeenCalled();
  });

  it("counts invalid and conflicting untracked pools only in the census diagnostics", async () => {
    const pair = { ...FAKE_DL_POOLS.at(-1)!, pool: "weth-wbtc", symbol: "WETH-WBTC", stablecoin: false };
    const data = [
      ...FAKE_DL_POOLS, { ...pair, pool: "bad-volume", volumeUsd1d: -1 },
      { ...pair, pool: undefined }, pair, { ...pair, volumeUsd1d: 10_000 },
    ];
    mockPrimaryFeeds({ yieldsBody: { data } });
    const result = await fetchPrimary();
    expect(result.dlYieldsAvailable).toBe(true);
    expect(result.pools).toEqual(FAKE_DL_POOLS);
    expect(result.poolRejections).toEqual([]);
    expect(logWorkerEvent).toHaveBeenCalledWith(expect.objectContaining({
      event: "defillama-yields-loaded",
      metadata: { rawPoolCount: data.length, distinctPoolCount: FAKE_DL_POOLS.length, rejectedUntrackedCount: 4 },
    }));
  });

  it.each(["valid-first", "invalid-first"])("quarantines both twins when one has invalid volume (%s)", async (order) => {
    const valid = { ...FAKE_DL_POOLS.at(-1)!, pool: "duplicate", volumeUsd1d: 10_000 };
    const invalid = { ...valid, volumeUsd1d: -1 };
    const twins = order === "valid-first" ? [valid, invalid] : [invalid, valid];
    mockPrimaryFeeds({ yieldsBody: { data: [...FAKE_DL_POOLS, ...twins] } });
    const result = await fetchPrimary();
    expect(result.dlYieldsAvailable).toBe(true);
    expect(result.pools).toEqual(FAKE_DL_POOLS);
    expect(result.poolRejections).toMatchObject([
      { reason: "invalid-pool-volume", count: 1, poolIds: [valid.pool], attributionUnavailable: false },
      { reason: "conflicting-pool-observations", count: 1, poolIds: [valid.pool], attributionUnavailable: false },
    ]);
  });

  it.each(["valid-first", "invalid-first"] as const)(
    "blocks full mode, breaker success, and cache write when the sole tracked DEX twin has a malformed symbol and bad volume (%s)",
    async (order) => {
      const valid = { ...FAKE_DL_POOLS.at(-1)!, pool: "sole-dex-uuid", volumeUsd1d: 10_000 };
      const malformedTwin = { ...valid, symbol: null, volumeUsd1d: -1 } as unknown as LlamaPool;
      const twins = order === "valid-first" ? [valid, malformedTwin] : [malformedTwin, valid];
      const padding = FAKE_DL_POOLS.slice(0, -1);
      mockPrimaryFeeds({ yieldsBody: { data: [...padding, ...twins] } });
      const result = await fetchPrimary();
      expect(result).toMatchObject({
        dlYieldsAvailable: false,
        dlYieldsFailureReason: "no-usable-tracked-pools",
        pools: [],
        poolRejections: [],
      });
      expect(recordOutcome).not.toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, true);
      expect(buildDlStablecoinPoolsCache).not.toHaveBeenCalled();
    },
  );

  it.each(["valid-first", "invalid-first"] as const)(
    "quarantines a physical-address twin even when project and symbol are missing on the malformed duplicate (%s)",
    async (order) => {
      const valid = { ...FAKE_DL_POOLS.at(-1)!, pool: hex("9"), volumeUsd1d: 10_000 };
      const malformedTwin = { chain: valid.chain, pool: valid.pool, project: null, symbol: null, volumeUsd1d: -1 } as unknown as LlamaPool;
      const twins = order === "valid-first" ? [valid, malformedTwin] : [malformedTwin, valid];
      const padding = FAKE_DL_POOLS.slice(0, -1);
      mockPrimaryFeeds({ yieldsBody: { data: [...padding, ...twins] } });
      const result = await fetchPrimary();
      expect(result).toMatchObject({
        dlYieldsAvailable: false,
        dlYieldsFailureReason: "no-usable-tracked-pools",
        pools: [],
        poolRejections: [],
      });
      expect(recordOutcome).not.toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, true);
      expect(buildDlStablecoinPoolsCache).not.toHaveBeenCalled();
    },
  );

  it("excludes a valid untracked twin from the distinct floor when its duplicate has invalid volume", async () => {
    const pair = { ...FAKE_DL_POOLS.at(-1)!, pool: "untracked", symbol: "WETH-WBTC", stablecoin: false };
    const data = [...FAKE_DL_POOLS.slice(2), pair, { ...pair, volumeUsd7d: -1 }];
    mockPrimaryFeeds({ yieldsBody: { data } });
    expect(await fetchPrimary()).toMatchObject({
      dlYieldsAvailable: false, dlYieldsFailureReason: "short-payload", pools: [], poolRejections: [],
    });
  });

  it("retains only the independent DEX pool after conflicts and identical repeats", async () => {
    const dex = FAKE_DL_POOLS.at(-1)!;
    const survivor = { ...dex, pool: "independent" };
    mockPrimaryFeeds({ yieldsBody: { data: [...FAKE_DL_POOLS, survivor, { ...dex, tvlUsd: 300_000 }, { ...survivor }] } });
    const result = await fetchPrimary();
    expect(result.dlYieldsAvailable).toBe(true);
    expect(result.pools.filter((row) => row.exposure === "multi")).toEqual([survivor]);
    expect(result.poolRejections).toMatchObject([{ reason: "conflicting-pool-observations", count: 2 }]);
  });

  it("retains the Yield cache when tracked DEX pools survive but every relevant Yield row fails", async () => {
    const data = FAKE_DL_POOLS.map((row, i) => i === 0 ? { ...row, tvlUsd: null }
      : { ...row, project: "uniswap-v3", exposure: "multi" });
    mockPrimaryFeeds({ yieldsBody: { data } });
    expect(await fetchPrimary()).toMatchObject({ dlYieldsAvailable: true });
    expect(buildDlStablecoinPoolsCache).not.toHaveBeenCalled();
  });

  it("isolates an entirely invalid pool census and transport errors on Curve", async () => {
    mockPrimaryFeeds({ yieldsBody: { data: Array(1000).fill(null) }, curve: async () => { throw new Error("offline"); } });
    expect(await fetchPrimary()).toMatchObject({ dlYieldsAvailable: false, curveFailedChains: [...CURVE_CHAINS] });
    expect(vi.mocked(setCache).mock.calls.some(([, key]) => key === "dl-stablecoin-pools")).toBe(false);
  });

  it.each([null, { data: null }, { data: {} }, { data: [FAKE_DL_POOLS[0]] }])("keeps malformed transport envelopes source-wide (%j)", async (body) => {
    mockPrimaryFeeds({ yieldsBody: body, curve: () => null });
    expect(await fetchPrimary()).toMatchObject({ pools: [], dlYieldsAvailable: false });
    expect(vi.mocked(setCache).mock.calls.some(([, key]) => key === "dl-stablecoin-pools")).toBe(false);
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, false, { fence: { kind: "closed-era" } });
  });

  it.each(["symbol", "underlyingTokens", "null-row"] as const)("quarantines malformed %s while retaining healthy tracked pools and attributed quality deficits", async (field) => {
    const malformedPool = (field === "null-row" ? null : { ...FAKE_DL_POOLS[0], ...(field === "symbol" ? { symbol: null } : { underlyingTokens: [42] }) }) as unknown as LlamaPool;
    mockPrimaryFeeds({ yieldsBody: { data: [malformedPool, ...FAKE_DL_POOLS.slice(1)] } });
    const result = await fetchPrimary();
    expect(result).toMatchObject({
      pools: FAKE_DL_POOLS.slice(1), rawPoolCount: FAKE_DL_POOLS.length, dlYieldsAvailable: true,
      poolRejections: [{ reason: "invalid-pool-identity", count: 1, poolIds: [field === "null-row" ? "unknown" : "pool-0"], tvlUsd: field === "null-row" ? 0 : FAKE_DL_POOLS[0].tvlUsd }],
    });
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_YIELDS, true, { fence: { kind: "closed-era" } });
    expect(vi.mocked(logWorkerEvent)).toHaveBeenCalledWith(expect.objectContaining({
      event: "defillama-pools-quarantined",
      metadata: { reason: "invalid-pool-identity", rejectedPoolCount: 1, poolIds: [field === "null-row" ? "unknown" : "pool-0"] },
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

    const pool = makeApiPool(hex("1"), US_PAIR);
    const { curvePoolMap } = await runCurveLookups(CURVE_CHAINS.map((c) => c === "taiko" ? { data: { poolData: [pool as CurvePool] } } : null));
    expect([curvePoolMap.get(`taiko:${pool.address}`)?.poolAddress, curvePoolMap.get(`taiko:${pool.address}`)?.liteNgCoins]).toEqual([pool.address, undefined]);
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
    const address = hex("1"), pool = makeApiPool(address, US_PAIR);
    Object.assign(pool.coins[0]!, { [field!]: value });
    const { curvePoolMap, priceObservations } = await runCurveLookups([{ data: { poolData: [pool] } }] as CurveApiPayload[], new Map([["USDC", ["usdc-circle"]]]));
    const entry = curvePoolMap.get(`ethereum:${address}`);
    expect(entry).toMatchObject({ poolAddress: address, tvl: 200_000, balanceRatio: null, tokenPrices: {} });
    expect([entry?.balanceDetails, entry?.executionCoins, priceObservations.size]).toEqual([undefined, undefined, 0]);
    const lite = await runCurveLookups(CURVE_CHAINS.map((c) => c === "monad" ? { data: { poolData: [{ ...pool, registryId: "factory-stable-ng" } as CurvePool] } } : null));
    expect([lite.curvePoolMap.get(`monad:${address}`)?.liteNgCoins, lite.curvePoolMap.get(`monad:${address}`)?.balanceRatio]).toEqual([
      field === "decimals" ? undefined : pool.coins.map(({ address, symbol, decimals }) => ({ address, symbol, decimals: Number(decimals) })), null,
    ]);
  });

  it.each(["0", " +0e0 "])("keeps explicit Curve zero %s measured", async (zero) => {
    const pool = makeApiPool("0xpool", US_PAIR);
    pool.coins[0]!.poolBalance = zero;
    const { curvePoolMap } = await runCurveLookups([{ data: { poolData: [pool] } }] as CurveApiPayload[], new Map([["USDC", ["usdc-circle"]]]));
    expect(curvePoolMap.get("ethereum:0xpool")).toMatchObject({
      balanceRatio: 0, balanceDetails: [{ symbol: "USDC", balancePct: 0, isTracked: true }, { symbol: "USDT", balancePct: 100, isTracked: false }],
    });
  });

  it.each([["12398938862749059986430614", 0.8901], ["11036306658186216357784388", undefined]])(
    "sizes the reviewed LUSD/3CRV lock from LP supply %s", async (totalSupply, lpShare) => {
      const pool = { ...makeApiPool("0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA", [{ symbol: "A", address: "0x1" }, { symbol: "B", address: "0x2" }]), totalSupply };
      const { curvePoolMap } = await runCurveLookups([{ data: { poolData: [pool] } }] as CurveApiPayload[]);
      expect(curvePoolMap.get("ethereum:0xed279fdd11ca84beef15af5d39bb4d4bee23f0ca")?.permanentLiquidity?.lpShare).toBe(lpShare);
    });

  it("withholds overflowed Curve USD legs and aggregate balances", async () => {
    for (const usdPrice of [2, 1]) {
      const pool = makeApiPool("0xpool", US_PAIR);
      for (const coin of pool.coins) Object.assign(coin, { poolBalance: "1e308", decimals: "0", usdPrice });
      const { curvePoolMap } = await runCurveLookups([{ data: { poolData: [pool] } }] as CurveApiPayload[]);
      expect([curvePoolMap.get("ethereum:0xpool")?.balanceRatio, curvePoolMap.get("ethereum:0xpool")?.balanceDetails]).toEqual([null, undefined]);
    }
  });

  it("uses one computed Curve USD balance surface for ratio and balance details", async () => {
    const addr = hex("1"), usdc = ETH_USDC, usdt = ETH_USDT;
    const pool = makeApiPool(addr, [{ symbol: "USDC", address: usdc }, { symbol: "USDT", address: usdt }]);
    pool.coins[0]!.poolBalance = "120000000000";
    pool.coins[1]!.poolBalance = "80000000000";
    const { curvePoolMap, priceObservations } = await buildCurveLookups(
      [{ generatedTimeMs: 1_800_000_000_000, readStartedAtSec: 1_800_000_240, data: { poolData: [pool] } }] as CurveApiPayload[],
      new Map([["USDC", ["usd-coin"]], ["USDT", ["tether"]]]),
      new Map([["USDC", new Map([["ethereum", ["usd-coin"]]])], ["USDT", new Map([["ethereum", ["tether"]]])]]),
      new Map([[`ethereum:${usdc}`, "usd-coin"], [`ethereum:${usdt}`, "tether"]]),
    );
    const entry = curvePoolMap.get(`ethereum:${addr}`)!;
    expect([entry.priceObservedAt, entry.poolCoins, curvePoolMap.get("ethereum:USDC-USDT"), entry.tokenPrices, entry.balanceDetails])
      .toEqual([null, undefined, entry, { "usd-coin": 1, tether: 1 }, [{ symbol: "USDC", balancePct: 60, isTracked: true }, { symbol: "USDT", balancePct: 40, isTracked: true }]]);
    expect(entry.balanceRatio).toBeCloseTo(80_000 / 120_000, 5);
    const expectedObs = { price: 1, tvl: 200_000, chain: "ethereum", protocol: "curve", poolKey: `ethereum:${addr}`, identityConfidence: "exact", sourceFamily: "dl" };
    expect(priceObservations.get("usd-coin")).toEqual([expect.objectContaining({ ...expectedObs, observedAt: null })]);
    expect(priceObservations.get("tether")).toEqual([expect.objectContaining(expectedObs)]);
  });

  it("retains every reviewed shadow metapool physical identity and no address variants", () => {
    const poolIdentities = CURVE_R3_METAPOOL_POLICIES.map((policy) => [policy.chain, policy.poolAddress] as const);
    expect(poolIdentities.length).toBeGreaterThan(0);
    for (const [chain, poolAddress] of poolIdentities) {
      expect([shouldRetainCurveCompositePoolIdentity(chain, poolAddress), shouldRetainCurveCompositePoolIdentity(chain, `${poolAddress.slice(0, -1)}${poolAddress.endsWith("0") ? "1" : "0"}`)]).toEqual([true, false]);
    }
  });

  it("retains extra physical coin identity only for reviewed composite Curve pools", async () => {
    const makeCompositePool = (address: string, isMetaPool: boolean, coins: Array<{ symbol: string; address: string; decimals: string; isBasePoolLpToken?: boolean }>, basePoolAddress: string | null = null) => ({
      ...makeApiPool(address, coins), isMetaPool, basePoolAddress, coins: coins.map((coin) => ({ ...coin, poolBalance: "1000000000000000000", usdPrice: 1 })),
    });
    const usd1BasePool = "0x4f493b7de8aac7d55f71853688b1f7c8f0243c85", unreviewedAddr = hex("1");
    const { curvePoolMap } = await runCurveLookups([{ data: { poolData: [
      makeCompositePool(CURVE_DOLA_SUSDE_COMPOSITE_POOL_ADDRESS, false, [{ symbol: "DOLA", address: "0x865377367054516e17014ccded1e7d814edc9ce4", decimals: "18" }, { symbol: "sUSDe", address: "0x9d39a5de30e57443bff2a8307a4256c8797a3497", decimals: "18" }]),
      makeCompositePool(CURVE_USD1_COMPOSITE_POOL_ADDRESS, true, [{ symbol: "USD1", address: "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", decimals: "18" }, { symbol: "crv2pool", address: usd1BasePool, decimals: "18", isBasePoolLpToken: true }], usd1BasePool),
      makeCompositePool(unreviewedAddr, true, [{ symbol: "OTHER", address: ETH_USDC, decimals: "6" }, { symbol: "otherLP", address: hex("2"), decimals: "18", isBasePoolLpToken: true }], hex("2")),
    ] } }]);
    expect(curvePoolMap.get(`ethereum:${CURVE_DOLA_SUSDE_COMPOSITE_POOL_ADDRESS}`)?.poolCoins).toHaveLength(2);
    expect(curvePoolMap.get(`ethereum:${CURVE_USD1_COMPOSITE_POOL_ADDRESS}`)?.poolCoins).toEqual([
      expect.objectContaining({ symbol: "USD1", isBasePoolLpToken: false }), expect.objectContaining({ address: usd1BasePool, symbol: "crv2pool", isBasePoolLpToken: true }),
    ]);
    expect([curvePoolMap.get(`ethereum:${unreviewedAddr}`)?.poolCoins, curvePoolMap.get(`ethereum:${unreviewedAddr}`)?.basePoolAddress]).toEqual([undefined, undefined]);
  });

  it("retains exact NXUSD metapool underlying output identity only on the reviewed pool", async () => {
    const avalancheIndex = CURVE_CHAINS.indexOf("avalanche"), basePoolAddress = "0x7f90122BF0700F9E7e1F688fe926940E8839F353";
    const pool = {
      ...makeApiPool(CURVE_NXUSD_COMPOSITE_POOL_ADDRESS, [], 328_267), name: "NXUSD/av3CRV", amplificationCoefficient: "200", isMetaPool: true, registryId: "factory", creationTs: 0, basePoolAddress,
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
    curvePayloads[avalancheIndex] = { data: { poolData: [pool, { ...pool, address: hex("1") }] } };
    const { curvePoolMap } = await runCurveLookups(curvePayloads);
    expect(curvePoolMap.get(`avalanche:${CURVE_NXUSD_COMPOSITE_POOL_ADDRESS}`)).toMatchObject({
      basePoolAddress,
      poolCoins: [{ symbol: "NXUSD", decimals: 18, isBasePoolLpToken: false }, { symbol: "av3CRV", decimals: 18, isBasePoolLpToken: true }],
      underlyingCoins: [{ symbol: "NXUSD", decimals: 18 }, { symbol: "avDAI", decimals: 18 }, { address: "0x46A51127C3ce23fb7AB1DE06226147F446e4a857", symbol: "avUSDC", decimals: 6, usdPrice: 0.99986 }, { symbol: "avUSDT", decimals: 6 }],
    });
    expect(curvePoolMap.get(`avalanche:${hex("1")}`)?.underlyingCoins).toBeUndefined();
  });

  it("skips Curve fingerprinting for malformed coin addresses while preserving later pools", async () => {
    const p1 = hex("1"), p2 = hex("2");
    const { curvePoolMap, priceObservations } = await buildCurveLookups(
      [{ data: { poolData: [makeApiPool(p1, [{ symbol: "USDC", address: null }, { symbol: "USDT", address: ETH_USDT }]), makeApiPool(p2, [{ symbol: "USDC", address: ETH_USDC }, { symbol: "USDT", address: ETH_USDT }])] } }] as never,
      new Map([["USDC", ["usd-coin"]]]), new Map([["USDC", new Map([["ethereum", ["usd-coin"]]])]]), new Map([[`ethereum:${ETH_USDC}`, "usd-coin"]]),
    );
    expect([curvePoolMap.has(`ethereum:${p1}`), curvePoolMap.has(`ethereum:${p2}`), curvePoolMap.get(`fp:ethereum:curve:${[ETH_USDC, ETH_USDT].sort().join(":")}`)])
      .toEqual([true, true, curvePoolMap.get(`ethereum:${p2}`)]);
    expect(priceObservations.get("usd-coin")).toEqual(expect.arrayContaining([expect.objectContaining({ poolKey: `ethereum:${p2}`, identityConfidence: "exact" })]));
  });

  it("quarantines malformed Curve rows individually and marks the chain census incomplete", async () => {
    const good = makeApiPool(hex("1"), [{ symbol: "USDC", address: hex("a") }, { symbol: "USDT", address: hex("b") }]);
    const later = makeApiPool(hex("2"), [{ symbol: "USDC", address: hex("a") }, { symbol: "DAI", address: hex("c") }]);
    const throwing = makeApiPool(hex("3"), [{ symbol: "A", address: 5 }, { symbol: "B", address: 6 }]);
    const { curvePoolMap, curveIncompleteCensusChains } = await runCurveLookups([{ data: { poolData: [good, null, { ...good, address: 42 }, { ...good, coins: "bad" }, throwing, later] } }] as never);
    expect([hex("1"), hex("2"), hex("3")].map((address) => curvePoolMap.has(`ethereum:${address}`))).toEqual([true, true, false]);
    expect([...curveIncompleteCensusChains]).toEqual(["ethereum"]);
    const twin = makeApiPool(hex("4"), good.coins), fp = `fp:ethereum:curve:${hex("a")}:${hex("b")}`;
    const clean = await runCurveLookups([{ data: { poolData: [good, { ...twin, isBroken: true, amplificationCoefficient: null }] } }] as never);
    expect(clean.curveIncompleteCensusChains.size).toBe(0);
    for (const bad of [{ ...twin, amplificationCoefficient: null }, { ...twin, amplificationCoefficient: "100oops" }, { ...twin, registryId: 42 }]) {
      const out = await runCurveLookups([{ data: { poolData: [good, bad] } }] as never);
      expect([[...out.curvePoolMap.keys()].filter((key) => key.includes(hex("4")) || key.startsWith("fp:")), [...out.curveIncompleteCensusChains],
        out.curvePoolCandidatesByFingerprint.get(fp)?.map((c) => c.poolAddress)]).toEqual([[fp], ["ethereum"], [hex("1")]]);
    }
  });

  it("indexes pools by coin-set fingerprint and fails closed on duplicates", async () => {
    const FRAX = "0x853d955acef822db058eb8505911ed77f175b99e";
    const ab = [{ symbol: "USDC", address: ETH_USDC }, { symbol: "USDT", address: ETH_USDT }], af = [{ symbol: "USDC", address: ETH_USDC }, { symbol: "FRAX", address: FRAX }];
    const poolData = [makeApiPool(hex("1"), ab), makeApiPool(hex("2"), af), makeApiPool(hex("3"), ab), makeApiPool(hex("4"), af, 40)] as CurvePool[];
    const { curvePoolMap, curvePoolCandidatesByFingerprint, curveBelowFloorTwinFingerprints } = await runCurveLookups([{ data: { poolData } }]);
    const dupFp = `fp:ethereum:curve:${[ETH_USDC, ETH_USDT].sort().join(":")}`, uniqFp = `fp:ethereum:curve:${[ETH_USDC, FRAX].sort().join(":")}`, uEnt = curvePoolMap.get(`ethereum:${hex("2")}`);
    expect([curvePoolMap.has(dupFp), curvePoolMap.has("ethereum:USDC-USDT"), curvePoolCandidatesByFingerprint.get(dupFp)?.map((e) => e.poolAddress)]).toEqual([false, false, [hex("1"), hex("3")]]);
    expect([curvePoolMap.get(uniqFp), curvePoolCandidatesByFingerprint.get(uniqFp), curvePoolMap.has(`ethereum:${hex("1")}`), curvePoolMap.has(`ethereum:${hex("3")}`), curvePoolMap.has(`ethereum:${hex("4")}`)]).toEqual([uEnt, [uEnt], true, true, true]);
    const rev = await runCurveLookups([{ data: { poolData: [...poolData].reverse() } }]);
    for (const r of [{ curveBelowFloorTwinFingerprints, curvePoolMap }, rev]) {
      expect([r.curveBelowFloorTwinFingerprints.has(uniqFp), r.curvePoolMap.get("ethereum:FRAX-USDC")?.poolAddress]).toEqual([true, uEnt?.poolAddress]);
    }
  });

  it("keeps one exact fingerprint when Curve exposes the same physical pool through two registries", async () => {
    const LUSD = "0x5f98805a4e8be255a32880fdec7f6728c6568ba0", THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
    const makeRegistryView = (registryId: "main" | "factory") => ({
      ...makeApiPool(CURVE_LUSD_3CRV_METAPOOL_ADDRESS, [], 11_900_000), name: "LUSD/3Crv", amplificationCoefficient: "500", isMetaPool: true, registryId,
      usdTotalExcludingBasePool: 1_700_000, basePoolAddress: "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7", underlyingCoins: [],
      coins: [
        { symbol: "LUSD", address: LUSD, poolBalance: "1683708673575847743884936", usdPrice: 1, decimals: "18", isBasePoolLpToken: false },
        { symbol: "3Crv", address: THREE_CRV, poolBalance: "9827744887275855307610500", usdPrice: 1, decimals: "18", isBasePoolLpToken: true },
      ],
    });
    const { curvePoolMap, curvePoolCandidatesByFingerprint } = await buildCurveLookups(
      [{ data: { poolData: [makeRegistryView("main"), makeRegistryView("factory")] } }], new Map(), new Map(), new Map([[`ethereum:${LUSD}`, "lusd-liquity"]]),
    );
    const fingerprint = buildPoolFingerprint("ethereum", "curve", [LUSD, THREE_CRV])!;
    const addressEntry = curvePoolMap.get(`ethereum:${CURVE_LUSD_3CRV_METAPOOL_ADDRESS}`);
    expect([addressEntry?.registryId, addressEntry?.tvl, addressEntry?.balanceRatioById, curvePoolMap.get(fingerprint), curvePoolCandidatesByFingerprint.get(fingerprint)])
      .toEqual(["factory", 11_900_000, { "lusd-liquity": 1 }, addressEntry, [addressEntry]]);
    expect(addressEntry?.curveBasePoolOverlap).toMatchObject({ basePoolKey: "ethereum:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7" });
    expect(addressEntry?.curveBasePoolOverlap?.lpLegTvlUsd).toBeCloseTo(9_827_744.887, 2);
    expect(addressEntry?.balanceRatio).toBeCloseTo(0.17, 2);
    expect(buildCurveCompositeMeasuredExecutionTarget({
      curveData: addressEntry, chain: "ethereum", stablecoinId: "lusd-liquity",
      chainAddressToId: new Map([[`ethereum:${LUSD}`, "lusd-liquity"], ["ethereum:0x6b175474e89094c44da98b954eedeac495271d0f", "dai-makerdao"], [`ethereum:${ETH_USDC}`, "usdc-circle"], [`ethereum:${ETH_USDT}`, "usdt-tether"]]),
      stablecoinPriceById: new Map([["lusd-liquity", 1], ["dai-makerdao", 1], ["usdc-circle", 1], ["usdt-tether", 1]]), retainedTvlUsd: 1_700_000, capturedAt: 1_788_220_800,
    })).toMatchObject({ stablecoinId: "lusd-liquity", adapterProfileId: "curve-stableswap-ng-metapool-underlying-v1", poolId: `ethereum:${CURVE_LUSD_3CRV_METAPOOL_ADDRESS}` });
  });

});
