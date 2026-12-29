import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/circuit-breaker", () => ({ shouldAttemptFetch: vi.fn(async () => true), recordOutcome: vi.fn(async () => {}) }));
vi.mock("../../../lib/fetch-retry", () => ({ fetchJsonWithRetry: vi.fn(async () => ({ response: new Response("{}", { status: 200 }), body: {} })) }));
vi.mock("../../../lib/db-cache", () => ({ setCache: vi.fn(async () => {}), getCache: vi.fn(async () => null) }));
vi.mock("../../../lib/structured-log", () => ({ logWorkerEvent: vi.fn(), logWorkerEventArgs: vi.fn() }));

import { shouldAttemptFetch, recordOutcome } from "../../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { fetchJsonWithRetry } from "../../../lib/fetch-retry";
import type { CurveApiPayload, CurvePool } from "../types";
import { buildCurveLookups, fetchDataSources } from "../fetch-primary";
import { CURVE_CHAINS, curvePoolsApiUrl } from "../constants";
import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { CURVE_DOLA_SUSDE_COMPOSITE_POOL_ADDRESS, CURVE_LUSD_3CRV_METAPOOL_ADDRESS, CURVE_NXUSD_COMPOSITE_POOL_ADDRESS, CURVE_USD1_COMPOSITE_POOL_ADDRESS } from "@shared/lib/curve-composite-identities";
import { CURVE_R3_METAPOOL_POLICIES, shouldRetainCurveCompositePoolIdentity } from "@shared/lib/curve-composite-policies";
import { buildCurveCompositeMeasuredExecutionTarget } from "../../measured-execution/curve-composite";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { makeApiPool } from "./fetch-primary.test-support";
import { setCache } from "../../../lib/db-cache";

function makeDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => { resolve = r; }), resolve };
}

const hex = (c: string) => `0x${c.repeat(40)}`;
const ETH_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", ETH_USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const US_PAIR = [{ symbol: "USDC", address: "0xusdc" }, { symbol: "USDT", address: "0xusdt" }];
const runCurveLookups = (payloads: Array<CurveApiPayload | null>, sym = new Map(), scoped = new Map(), addr = new Map()) => buildCurveLookups(payloads, sym, scoped, addr);

function curveChainFromUrl(url: string): string | null {
  return CURVE_CHAINS.find((chain) => curvePoolsApiUrl(chain) === url) ?? null;
}

const EMPTY_CURVE = { data: { poolData: [] } };

function mockPrimaryFeeds({
  protocols = [],
  curve = () => EMPTY_CURVE,
}: {
  protocols?: unknown;
  curve?: (chain: string) => typeof EMPTY_CURVE | null | Promise<typeof EMPTY_CURVE | null>;
}) {
  vi.mocked(fetchJsonWithRetry).mockImplementation(async (input) => {
    const url = new URL(input);
    const respond = (body: unknown) => ({ response: new Response(""), body });
    if (url.href === "https://api.llama.fi/protocols") return protocols === null ? null : respond(protocols);
    const chain = curveChainFromUrl(url.href);
    if (!chain) throw new Error(`Unexpected fetch ${url.href}`);
    const body = await curve(chain);
    return body === null ? null : respond(body);
  });
}

function fetchPrimary() {
  return fetchDataSources(makeNoopD1());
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
    expect(result.nonDexProjects).toEqual(new Set(["yearn-finance"]));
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

  it.each([[], ["ethereum"]])("names the failed Curve chains when only %j answers", async (...answered: string[]) => {
    mockPrimaryFeeds({ curve: (chain) => answered.includes(chain) ? EMPTY_CURVE : null });
    const result = await fetchPrimary();
    expect(result.curveFailedChains).toEqual(CURVE_CHAINS.filter((chain) => !answered.includes(chain)));
    expect(vi.mocked(recordOutcome)).toHaveBeenCalledWith(expect.anything(), "curve-liquidity-api", false);
  });

  it("reads only Protocols and Curve, caching categories and capping active venues", async () => {
    const protocols = [
      { slug: "curve-dex", category: "Dexs", tvl: 500_000 },
      { slug: "retired", category: "Dexs", tvl: 2e6, deprecated: true },
      { slug: "vault", category: "Yield Aggregator", tvl: 3e6 },
    ];
    mockPrimaryFeeds({ protocols });
    expect(await fetchPrimary()).toMatchObject({
      dlProtocolsAvailable: true, dexProjects: new Set(["curve-dex"]), protocolTvlCaps: new Map([["curve", 500_000]]),
    });
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.map(([url]) => url))
      .toEqual(["https://api.llama.fi/protocols", ...CURVE_CHAINS.map(curvePoolsApiUrl)]);
    expect(setCache).toHaveBeenCalledOnce();
    expect(setCache).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_PROTOCOLS,
      JSON.stringify({ protocols: protocols.map(({ slug, category }) => ({ slug, category })) }), undefined);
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
    await expect(fetchDataSources(makeNoopD1(), AbortSignal.abort())).rejects.toThrow("aborted");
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
    expect([entry.priceObservedAt, entry.poolCoins, entry.tokenPrices, entry.balanceDetails])
      .toEqual([null, undefined, { "usd-coin": 1, tether: 1 }, [{ symbol: "USDC", balancePct: 60, isTracked: true }, { symbol: "USDT", balancePct: 40, isTracked: true }]]);
    expect(entry.balanceRatio).toBeCloseTo(80_000 / 120_000, 5);
    const expectedObs = { price: 1, tvl: 200_000, chain: "ethereum", protocol: "curve", poolKey: `ethereum:${addr}`, identityConfidence: "exact", sourceFamily: "direct_api" };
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
      .toEqual([true, true, undefined]);
    expect(priceObservations.get("usd-coin")).toEqual(expect.arrayContaining([expect.objectContaining({ poolKey: `ethereum:${p2}`, identityConfidence: "exact" })]));
  });

  it("quarantines malformed Curve rows individually and marks the chain census incomplete", async () => {
    const good = makeApiPool(hex("1"), [{ symbol: "USDC", address: hex("a") }, { symbol: "USDT", address: hex("b") }]);
    const later = makeApiPool(hex("2"), [{ symbol: "USDC", address: hex("a") }, { symbol: "DAI", address: hex("c") }]);
    const throwing = makeApiPool(hex("3"), [{ symbol: "A", address: 5 }, { symbol: "B", address: 6 }]);
    const { curvePoolMap, curveIncompleteCensusChains } = await runCurveLookups([{ data: { poolData: [good, null, { ...good, address: 42 }, { ...good, coins: "bad" }, throwing, later] } }] as never);
    expect([hex("1"), hex("2"), hex("3")].map((address) => curvePoolMap.has(`ethereum:${address}`))).toEqual([true, true, false]);
    expect([...curveIncompleteCensusChains]).toEqual(["ethereum"]);
    const twin = makeApiPool(hex("4"), good.coins);
    const clean = await runCurveLookups([{ data: { poolData: [good, { ...twin, isBroken: true, amplificationCoefficient: null }] } }] as never);
    expect(clean.curveIncompleteCensusChains.size).toBe(0);
    for (const bad of [{ ...twin, amplificationCoefficient: null }, { ...twin, amplificationCoefficient: "100oops" }, { ...twin, registryId: 42 }]) {
      const out = await runCurveLookups([{ data: { poolData: [good, bad] } }] as never);
      expect([...out.curvePoolMap.keys()]).toEqual([`ethereum:${hex("1")}`]);
      expect([...out.curveIncompleteCensusChains]).toEqual(["ethereum"]);
    }
  });

  it("indexes same-token pools by address even when one is below the scoring floor", async () => {
    const FRAX = "0x853d955acef822db058eb8505911ed77f175b99e";
    const ab = [{ symbol: "USDC", address: ETH_USDC }, { symbol: "USDT", address: ETH_USDT }], af = [{ symbol: "USDC", address: ETH_USDC }, { symbol: "FRAX", address: FRAX }];
    const poolData = [makeApiPool(hex("1"), ab), makeApiPool(hex("2"), af), makeApiPool(hex("3"), ab), makeApiPool(hex("4"), af, 40)] as CurvePool[];
    for (const rows of [poolData, [...poolData].reverse()]) {
      const result = await runCurveLookups([{ data: { poolData: rows } }]);
      expect([...result.curvePoolMap.keys()].sort()).toEqual(["1", "2", "3", "4"].map((id) => `ethereum:${hex(id)}`));
    }
  });

  it("keeps one exact address when Curve exposes the same physical pool through two registries", async () => {
    const LUSD = "0x5f98805a4e8be255a32880fdec7f6728c6568ba0", THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
    const makeRegistryView = (registryId: "main" | "factory") => ({
      ...makeApiPool(CURVE_LUSD_3CRV_METAPOOL_ADDRESS, [], 11_900_000), name: "LUSD/3Crv", amplificationCoefficient: "500", isMetaPool: true, registryId,
      usdTotalExcludingBasePool: 1_700_000, basePoolAddress: "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7", underlyingCoins: [],
      coins: [
        { symbol: "LUSD", address: LUSD, poolBalance: "1683708673575847743884936", usdPrice: 1, decimals: "18", isBasePoolLpToken: false },
        { symbol: "3Crv", address: THREE_CRV, poolBalance: "9827744887275855307610500", usdPrice: 1, decimals: "18", isBasePoolLpToken: true },
      ],
    });
    const { curvePoolMap } = await buildCurveLookups(
      [{ data: { poolData: [makeRegistryView("main"), makeRegistryView("factory")] } }], new Map(), new Map(), new Map([[`ethereum:${LUSD}`, "lusd-liquity"]]),
    );
    const addressEntry = curvePoolMap.get(`ethereum:${CURVE_LUSD_3CRV_METAPOOL_ADDRESS}`);
    expect([addressEntry?.registryId, addressEntry?.tvl, addressEntry?.balanceRatioById, curvePoolMap.size])
      .toEqual(["factory", 11_900_000, { "lusd-liquity": 1 }, 1]);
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
