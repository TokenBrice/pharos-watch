import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CURVE_POOL_CONFIGS, type CurvePoolConfig } from "@shared/lib/curve-pool-configs";
import { fetchCurveOnchainPrices, fetchCurveOracleEma } from "../curve-onchain";
import { configuredPrimaryUpstreamKeys } from "../dex-liquidity-price-lineage";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { fetchEvmBlockNumber, fetchEvmBlockTimestamp, fetchEvmCallHexAtBlock, fetchEvmRpcBatch, fetchEvmUint256AtBlock } from "../evm-rpc";

const curveExpandedPostA19 = readGzipJsonFixture<{ routes: Omit<CurvePoolConfig, "terminalQuoteAsset">[] }>(
  new URL("../../../../shared/lib/__tests__/fixtures/curve-expanded-post-a19.json.gz", import.meta.url),
);

vi.mock("../evm-rpc", () => ({
  fetchEvmBlockNumber: vi.fn(),
  fetchEvmBlockTimestamp: vi.fn(),
  fetchEvmCallHexAtBlock: vi.fn(),
  fetchEvmRpcBatch: vi.fn(),
  fetchEvmUint256AtBlock: vi.fn(),
}));

const mockEvmCall = vi.mocked(fetchEvmCallHexAtBlock);
const mockRpcBatch = vi.mocked(fetchEvmRpcBatch);
const mockBlockNumber = vi.mocked(fetchEvmBlockNumber);
const mockBlockTimestamp = vi.mocked(fetchEvmBlockTimestamp);

const FRESH_BLOCK_NUMBER = 19_000_000;
const NOW = 1_800_000_000_000;
const FRESH_BLOCK_TIMESTAMP = 1_799_999_970;
const PAR_MARK = { price: 1, observedAt: NOW / 1000 };
const THREE_POOL_ADDRESS = "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7";
const U18 = 10n ** 18n;
const addr = (n: number) => `0x${String(n).padStart(40, "0")}`;

const hexWord = (value: bigint | number | string): `0x${string}` =>
  `0x${BigInt(value).toString(16).padStart(64, "0")}` as `0x${string}`;

const makeCurveConfig = (overrides: Partial<CurvePoolConfig> = {}): CurvePoolConfig => ({
  stablecoinId: "usdt-tether", poolAddress: THREE_POOL_ADDRESS,
  inputIndex: 1, outputIndex: 2, inputDecimals: 6, outputDecimals: 6,
  chain: "ethereum", terminalQuoteAsset: "USDC", ...overrides,
});

describe("fetchCurveOnchainPrices", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mockBlockNumber.mockResolvedValue(FRESH_BLOCK_NUMBER);
    mockBlockTimestamp.mockResolvedValue(FRESH_BLOCK_TIMESTAMP);
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  const SUSDE_MARK = new Map([["susde-ethena", { price: 1.265, observedAt: FRESH_BLOCK_TIMESTAMP }]]);

  it("preserves all post-A19 RPC calldata, pinned blocks and route clocks", async () => {
    const baselineRoutes: CurvePoolConfig[] = curveExpandedPostA19.routes.filter((r) => r.stablecoinId !== "pmusd-precious-metals" && r.stablecoinId !== "nusd-neutrl")
      .map((r) => ({ ...r, terminalQuoteAsset: "USDC" }));
    const byPool = new Map(baselineRoutes.map((r) => [`${r.poolAddress}:${r.outputIndex}`, r]));
    mockEvmCall.mockImplementation(async (_c, addr, data) => {
      const route = byPool.get(`${addr}:${Number(BigInt(`0x${data.slice(74, 138)}`))}`) ?? CURVE_POOL_CONFIGS.find((c) => c.poolAddress === addr)!;
      return hexWord((route.outputDecimals === 2 ? 100n : 1n) * 10n ** BigInt(route.outputDecimals));
    });
    const baseline = await fetchCurveOnchainPrices(baselineRoutes, PAR_MARK), baselineCalls = [...mockEvmCall.mock.calls];
    mockEvmCall.mockClear();
    mockRpcBatch.mockImplementation(async (_c, calls) => calls.length === 5
      ? [hexWord("0x4c9edd5852cd905f086c759e8383e09bff1e68b3"), hexWord(18), hexWord(1_265_000_000_000_000_000n), hexWord(U18), hexWord(U18)]
      : (() => {
        const s = 10n ** BigInt(CURVE_POOL_CONFIGS.find((c) => c.poolAddress.toLowerCase() === ((calls[0]?.params?.[0] as { to?: string })?.to ?? "").toLowerCase())?.inputDecimals ?? 18);
        return [1_000_000n * s, 1_000_000n * U18, 100n * s, 50_000n * s].map(hexWord);
      })());
    const matching = await fetchCurveOnchainPrices(CURVE_POOL_CONFIGS.filter((c) => byPool.has(`${c.poolAddress}:${c.outputIndex}`)), PAR_MARK);
    expect([baseline.kind, baseline.value.prices.size]).toEqual(["ok", baselineRoutes.length]);
    expect([mockEvmCall.mock.calls, matching]).toStrictEqual([baselineCalls, baseline]);
    const full = await fetchCurveOnchainPrices(CURVE_POOL_CONFIGS, PAR_MARK, undefined, undefined, SUSDE_MARK);
    expect([full.kind, full.value.prices.size, full.value.sellGuardRejections]).toEqual(["ok", CURVE_POOL_CONFIGS.length, []]);
    expect([...full.value.observedAtByCoinId.values()]).toEqual(Array(CURVE_POOL_CONFIGS.length).fill(FRESH_BLOCK_TIMESTAMP));
  });

  it("keeps audited Curve route configs explicit and uniquely keyed per route", () => {
    const keys = CURVE_POOL_CONFIGS.map((c) => `${c.stablecoinId}:${c.chain}:${c.poolAddress.toLowerCase()}:${c.inputIndex}:${c.outputIndex}`);
    expect(new Set(keys).size).toBe(keys.length);
    const up = configuredPrimaryUpstreamKeys("alusd-alchemix");
    for (const k of ["ethereum:0x17f9682c9cd1a448b31c0428f1d0783ed13a9fa3", "ethereum:0x13e12bb0e6a2f1a3d6901a59a9d585e89a6243e1",
      "ethereum:0x4dece678ceceb27446b35c672dc7d61f30bad69e", "venue:bitstamp"]) expect(up.has(k)).toBe(true);
  });

  const guardedSellConfig = { minSellDepthQuoteTokens: 25_000, minSellInputBalanceTokens: 100_000, smallQuoteTokens: 1_000, impactQuoteTokens: 10_000 };
  const makeGuardedRoutes = (): [CurvePoolConfig, CurvePoolConfig] => [
    makeCurveConfig({ stablecoinId: "guarded-usd", poolAddress: "0xEcb0F0d68C19BdAaDAEbE24f6752A4Db34e2c2cb", outputIndex: 0, inputDecimals: 18, outputDecimals: 18, hop: { viaStablecoinId: "crvusd-curve" }, routeType: "one-hop", sellGuard: guardedSellConfig }),
    makeCurveConfig({ stablecoinId: "guarded-usd", poolAddress: "0xBf5047039F2980C21eB5692c790BAd8A9533b900", outputIndex: 0, inputDecimals: 18, outputDecimals: 18, hop: { viaStablecoinId: "frxusd-frax" }, routeType: "chained-hop", maxHopDepth: 2, sellGuard: guardedSellConfig }),
  ];

  it.each([
    [70_123, 3_501_403, 407, 3_948, true, null], [10_000, 3_501_403, 407, 3_948, false, "insufficient-sell-depth"],
    [70_123, 50_000, 407, 3_948, false, "input-balance"], [70_123, 3_501_403, 407, 3_700, false, "impact"], [null, 0, 0, 0, false, "rpc"],
  ] as const)("guarded route sellGuard (%s/%s/%s/%s -> %s, %s)", async (q, inp, sm, imp, accepted, reason) => {
    const [g] = makeGuardedRoutes(), crvusd = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "crvusd-curve")!;
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(a === g.poolAddress ? 2_444_903_644_452_049_000n : U18));
    mockRpcBatch.mockResolvedValue(q === null ? [hexWord(70_123n * U18), "0x", hexWord(407n * U18), hexWord(3_948n * U18)] : [q, inp, sm, imp].map((v) => hexWord(BigInt(v) * U18)));
    const { value } = await fetchCurveOnchainPrices([g, crvusd], PAR_MARK);
    expect([value.prices.has(g.stablecoinId), value.prices.get(crvusd.stablecoinId), mockRpcBatch.mock.calls[0]?.[1].map(({ params }) => params[1]), value.sellGuardRejections])
      .toEqual([accepted, 1, Array(4).fill("0x121eac0"), reason ? [expect.objectContaining({ stablecoinId: g.stablecoinId, poolAddress: g.poolAddress, reason })] : []]);
  });

  it("combines passing guarded routes via exit-depth weighted median, oldest clock, and unioned pool lineage", async () => {
    const g = makeGuardedRoutes(), crvusd = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "crvusd-curve")!;
    const frxusd = { ...CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "frxusd-frax")!, chain: "arbitrum" };
    mockBlockNumber.mockImplementation(async (c) => c === "ethereum" ? 100 : 200);
    mockBlockTimestamp.mockImplementation(async (c) => c === "ethereum" ? 1_799_999_980 : 1_799_999_850);
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(a === g[0].poolAddress ? 2_444_987_775_061_124_694n : a === g[1].poolAddress ? 2_450_980_392_156_862_745n : U18));
    const batch = (v: number[]) => v.map((n) => hexWord(BigInt(n) * U18));
    mockRpcBatch.mockResolvedValueOnce(batch([70_123, 3_501_403, 407, 3_948])).mockResolvedValueOnce(batch([65_177, 3_262_285, 406, 3_928]));
    const { value: both } = await fetchCurveOnchainPrices([...g, crvusd, frxusd], PAR_MARK);
    expect(both.prices.get("guarded-usd")).toBeCloseTo(0.409, 3);
    expect([both.observedAtByCoinId.get("guarded-usd"), both.routeTypeByCoinId.get("guarded-usd"), both.hopDepthByCoinId.get("guarded-usd"), both.pricePoolKeysByCoinId.get("guarded-usd")])
      .toEqual([1_799_999_850, "chained-hop", 2, [g[0].poolAddress, crvusd.poolAddress, g[1].poolAddress].map((p) => `ethereum:${p.toLowerCase()}`).concat(`arbitrum:${frxusd.poolAddress.toLowerCase()}`)]);
    mockRpcBatch.mockResolvedValueOnce(batch([10_000, 3_501_403, 407, 3_948])).mockResolvedValueOnce(batch([65_177, 3_262_285, 406, 3_928]));
    const { value: one } = await fetchCurveOnchainPrices([...g, crvusd, frxusd], PAR_MARK);
    expect(one.prices.get("guarded-usd")).toBeCloseTo(0.408, 3);
    expect(one.sellGuardRejections).toEqual([expect.objectContaining({ poolAddress: g[0].poolAddress, reason: "insufficient-sell-depth" })]);
  });

  it("uses depth-weighted median across 3 routes and falls back to median when depth is unavailable", async () => {
    const routes = [1, 2, 3].map((n) => makeCurveConfig({ stablecoinId: "multi", poolAddress: addr(n) }));
    mockEvmCall.mockResolvedValueOnce(hexWord(1_000_000)).mockResolvedValueOnce(hexWord(998_004)).mockResolvedValueOnce(hexWord(800_000));
    mockRpcBatch.mockResolvedValueOnce([hexWord(70_000_000_000n)]).mockResolvedValueOnce([hexWord(65_000_000_000n)]).mockResolvedValueOnce([hexWord(40_000_000_000n)]);
    expect((await fetchCurveOnchainPrices(routes, PAR_MARK)).value.prices.get("multi")).toBeCloseTo(1.002, 3);
    mockEvmCall.mockResolvedValueOnce(hexWord(1_000_000)).mockResolvedValueOnce(hexWord(800_000));
    mockRpcBatch.mockResolvedValue(null);
    expect((await fetchCurveOnchainPrices(routes.slice(0, 2), PAR_MARK)).value.prices.get("multi")).toBeCloseTo(1.125, 3);
  });

  it.each([null, { price: 0.87, observedAt: NOW / 1000 - 301 }])("withholds Curve prices without a fresh USDC/USD mark", async (mark) => {
    const { kind, value } = await fetchCurveOnchainPrices([makeCurveConfig()], mark);
    expect([kind, value.prices.size, mockEvmCall.mock.calls.length]).toEqual(["upstream-error", 0, 0]);
  });

  it.each([
    ["a 6-decimal output on a 1-unit quote", {}, 999_000, 1 / 0.999, "0x5e0d443f", 1n],
    ["an 18-decimal output", { stablecoinId: "dai-makerdao", outputIndex: 0, outputDecimals: 18 }, "1001000000000000000", 1 / 1.001, "0x5e0d443f", 1n],
    ["a 100-unit quote for a 2-decimal output", { stablecoinId: "gusd-gemini", inputIndex: 2, outputIndex: 0, outputDecimals: 2, useUnderlying: true }, 9997, 100 / 99.97, "0x07211ef7", 100n],
    ["get_dy_underlying", { stablecoinId: "lusd-liquity", inputIndex: 2, outputIndex: 0, outputDecimals: 18, useUnderlying: true }, "999000000000000000", 1 / 0.999, "0x07211ef7", 1n],
  ] as const)("implies the price from %s", async (_label, overrides, quote, price, selector, units) => {
    mockEvmCall.mockResolvedValue(hexWord(quote));
    const config = makeCurveConfig(overrides), id = config.stablecoinId;
    const { kind, value } = await fetchCurveOnchainPrices([config], PAR_MARK);
    expect([kind, value.prices.size]).toEqual(["ok", 1]);
    expect(value.prices.get(id)).toBeCloseTo(price, 8);
    expect([value.observedAtByCoinId.get(id), value.routeTypeByCoinId.get(id), value.hopDepthByCoinId.get(id)]).toEqual([FRESH_BLOCK_TIMESTAMP, "direct", 0]);
    expect(mockEvmCall).toHaveBeenCalledWith("ethereum", config.poolAddress, expect.stringMatching(`^${selector}`), FRESH_BLOCK_NUMBER, expect.any(Object));
    expect(BigInt(`0x${(mockEvmCall.mock.calls[0]![2] as string).slice(-64)}`)).toBe(units * 10n ** 6n);
  });

  it("returns no-data outcome when RPC returns null for every pool", async () => {
    mockEvmCall.mockResolvedValue(null);
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
    expect(outcome.kind).toBe("no-data");
    expect(outcome.value.prices.size).toBe(0);
  });

  it("quotes the USD1 crv2pool metapool through get_dy_underlying(USDC -> USD1) without claiming base-pool lineage", async () => {
    const usd1 = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "usd1-world-liberty-financial")!;
    expect(usd1).toMatchObject({ poolAddress: "0xC09e82f81Cb811DB0922dD48206fc2e212322caf", inputIndex: 1, outputIndex: 0, inputDecimals: 6, outputDecimals: 18, useUnderlying: true });
    mockEvmCall.mockResolvedValue(hexWord("1001003134504998648"));
    const { kind, value } = await fetchCurveOnchainPrices([usd1], PAR_MARK);
    expect([kind, value.observedAtByCoinId.get(usd1.stablecoinId), value.routeTypeByCoinId.get(usd1.stablecoinId),
      value.hopDepthByCoinId.get(usd1.stablecoinId), value.pricePoolKeysByCoinId.has(usd1.stablecoinId)]).toEqual(["ok", FRESH_BLOCK_TIMESTAMP, "direct", 0, false]);
    expect(value.prices.get(usd1.stablecoinId)).toBeCloseTo(1 / 1.0010031345049986, 10);
    const [chain, address, data, block] = mockEvmCall.mock.calls[0]!;
    expect([chain, address, block, (data as string).startsWith("0x07211ef7"), BigInt(`0x${(data as string).slice(10, 74)}`),
      BigInt(`0x${(data as string).slice(74, 138)}`), BigInt(`0x${(data as string).slice(138, 202)}`)]).toEqual(["ethereum", usd1.poolAddress, FRESH_BLOCK_NUMBER, true, 1n, 0n, 10n ** 6n]);
  });

  const crvusdHopBase = makeCurveConfig({
    stablecoinId: "crvusd-curve", poolAddress: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
    inputIndex: 0, outputIndex: 1, inputDecimals: 6, outputDecimals: 18,
  });
  const ghoHop = makeCurveConfig({
    stablecoinId: "gho-aave", poolAddress: "0x0001000100010001000100010001000100010001",
    inputIndex: 0, outputIndex: 1, inputDecimals: 18, outputDecimals: 18, hop: { viaStablecoinId: "crvusd-curve" },
  });

  it.each([["before", 0], ["after", 1]] as const)("multiplies a hop by its via-token price with the via config %s it", async (_label, viaIndex) => {
    const configs = viaIndex ? [ghoHop, crvusdHopBase] : [crvusdHopBase, ghoHop];
    mockEvmCall.mockImplementation(async (_chain, address) => hexWord(address === ghoHop.poolAddress ? "998000000000000000" : "999000000000000000"));
    const outcome = await fetchCurveOnchainPrices(configs, PAR_MARK);
    expect(outcome.value.prices.get("crvusd-curve")).toBeCloseTo(1.001, 3);
    expect(outcome.value.prices.get("gho-aave")).toBeCloseTo((1 / 0.998) * (1 / 0.999), 3);
    expect([outcome.value.routeTypeByCoinId.get("gho-aave"), outcome.value.hopDepthByCoinId.get("gho-aave")]).toEqual(["one-hop", 1]);
  });

  it.each(["usat-tether", "usdq-quantoz"])("converts the authored %s USDT ratio to USD and preserves the older parent clock", async (id) => {
    const t = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === id)!, usdt = { ...CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "usdt-tether")!, chain: "arbitrum" };
    mockBlockTimestamp.mockImplementation(async (c) => c === "arbitrum" ? 1_799_999_800 : 1_799_999_980);
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(a === t.poolAddress ? 10n ** BigInt(t.outputDecimals) : 1_020_000n));
    const { value } = await fetchCurveOnchainPrices([t, usdt], { price: 0.87, observedAt: 1_799_999_750 });
    expect(value.prices.get(id)).toBeCloseTo(0.87 / 1.02, 8);
    expect([value.pricePoolKeysByCoinId.get(id), value.routeTypeByCoinId.get(id), value.hopDepthByCoinId.get(id), value.observedAtByCoinId.get(id)])
      .toEqual([[`ethereum:${t.poolAddress.toLowerCase()}`, `arbitrum:${usdt.poolAddress.toLowerCase()}`], "one-hop", 1, 1_799_999_750]);
  });

  it.each(["missing", "stale"] as const)("withholds USDT-reference quotes when USDT is %s", async (dep) => {
    const targets = CURVE_POOL_CONFIGS.filter((c) => ["usat-tether", "usdq-quantoz"].includes(c.stablecoinId));
    const usdt = { ...CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "usdt-tether")!, chain: "arbitrum" };
    mockBlockTimestamp.mockImplementation(async (c) => c === "arbitrum" ? 1_799_999_699 : 1_799_999_980);
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(10n ** BigInt((targets.find((t) => t.poolAddress === a) ?? usdt).outputDecimals)));
    expect((await fetchCurveOnchainPrices(dep === "missing" ? targets : [...targets, usdt], PAR_MARK)).value.prices.size).toBe(0);
  });

  it("pins each cross-chain hop and propagates the older dependency timestamp", async () => {
    mockBlockNumber.mockImplementation(async (c) => c === "ethereum" ? 100 : 200);
    mockBlockTimestamp.mockImplementation(async (c) => c === "ethereum" ? 1_799_999_800 : 1_799_999_980);
    const via = makeCurveConfig({ stablecoinId: "via", chain: "ethereum" });
    const dep = makeCurveConfig({ stablecoinId: "dependent", chain: "arbitrum", poolAddress: addr(2), hop: { viaStablecoinId: "via" } });
    mockEvmCall.mockResolvedValue(hexWord(1_000_000));
    const { value } = await fetchCurveOnchainPrices([dep, via], PAR_MARK);
    expect([[...value.prices], [...value.observedAtByCoinId], mockEvmCall.mock.calls.map(([c, t, , b]) => [c, t, b]), mockBlockTimestamp.mock.calls.map(([c, b]) => [c, b])])
      .toEqual([[["dependent", 1], ["via", 1]], [["dependent", 1_799_999_800], ["via", 1_799_999_800]], [["arbitrum", dep.poolAddress, 200], ["ethereum", via.poolAddress, 100]], [["arbitrum", 200], ["ethereum", 100]]]);
  });

  it("handles hop RPC failure, oversized Vyper words, all-throw, partial throw, and block-number failure", async () => {
    mockEvmCall.mockResolvedValueOnce(null).mockResolvedValueOnce(hexWord("998000000000000000"));
    expect((await fetchCurveOnchainPrices([crvusdHopBase, ghoHop], PAR_MARK)).value.prices.size).toBe(0);
    const vyper = (`0x${hexWord("984321781412057132").slice(2)}00000002${"0".repeat(120)}000f4240${"0".repeat(56)}`) as `0x${string}`;
    mockEvmCall.mockResolvedValue(vyper);
    expect((await fetchCurveOnchainPrices([makeCurveConfig({ stablecoinId: "lusd-liquity", poolAddress: "0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA", inputIndex: 2, outputIndex: 0, outputDecimals: 18, useUnderlying: true })], PAR_MARK)).value.prices.get("lusd-liquity")).toBeCloseTo(1.016, 2);
    mockEvmCall.mockRejectedValue(new Error("network down"));
    expect(await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK)).toMatchObject({ kind: "upstream-error", value: { prices: new Map() } });
    mockEvmCall.mockReset().mockResolvedValueOnce(hexWord(999000)).mockRejectedValueOnce(new Error("rpc broke"));
    const partial = await fetchCurveOnchainPrices([makeCurveConfig(), makeCurveConfig({ stablecoinId: "usdc-usd-coin", inputIndex: 0, outputIndex: 1 })], PAR_MARK);
    expect([partial.kind, partial.value.prices.size]).toEqual(["ok", 1]);
    expect(partial.value.prices.get("usdt-tether")).toBeCloseTo(1.001, 3);
    mockBlockNumber.mockResolvedValue(null); mockEvmCall.mockClear();
    expect(await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK)).toMatchObject({ kind: "upstream-error", value: { prices: new Map() } });
    expect(mockEvmCall).not.toHaveBeenCalled();
  });

  const hopToken = (id: string, n: number, extra: Partial<CurvePoolConfig> = {}) => makeCurveConfig({
    stablecoinId: id, poolAddress: addr(n), inputIndex: 0, outputIndex: 1, inputDecimals: 18, outputDecimals: 18, ...extra,
  });

  it("enforces chained-hop opt-in, depth, cycles, missing via, and explicit trusted-wrapper metadata", async () => {
    mockEvmCall.mockResolvedValue(hexWord(U18));
    const gated = await fetchCurveOnchainPrices([hopToken("c", 3), hopToken("b", 2, { hop: { viaStablecoinId: "c" } }), hopToken("a", 1, { hop: { viaStablecoinId: "b" } })], PAR_MARK);
    expect([gated.value.prices.has("b"), gated.value.prices.has("a")]).toEqual([true, false]);
    const cyc = await fetchCurveOnchainPrices([hopToken("a", 1, { hop: { viaStablecoinId: "b" }, routeType: "chained-hop", maxHopDepth: 2 }), hopToken("b", 2, { hop: { viaStablecoinId: "a" }, routeType: "chained-hop", maxHopDepth: 2 })], PAR_MARK);
    expect([cyc.kind, cyc.value.prices.size]).toEqual(["no-data", 0]);
    const miss = await fetchCurveOnchainPrices([hopToken("a", 1, { hop: { viaStablecoinId: "b" } })], PAR_MARK);
    expect([miss.kind, miss.value.prices.has("a")]).toEqual(["no-data", false]);
    const wrap = await fetchCurveOnchainPrices([hopToken("w", 1, { routeType: "trusted-wrapper" })], PAR_MARK);
    expect([wrap.value.prices.get("w"), wrap.value.routeTypeByCoinId.get("w"), wrap.value.hopDepthByCoinId.get("w")]).toEqual([1, "trusted-wrapper", 0]);
    mockEvmCall.mockResolvedValueOnce(hexWord("997000000000000000")).mockResolvedValueOnce(hexWord("998000000000000000")).mockResolvedValueOnce(hexWord("999000000000000000"));
    const chained = await fetchCurveOnchainPrices([hopToken("a", 1, { hop: { viaStablecoinId: "b" }, routeType: "chained-hop", maxHopDepth: 2 }), hopToken("b", 2, { hop: { viaStablecoinId: "c" } }), hopToken("c", 3)], PAR_MARK);
    expect(chained.value.prices.get("a")).toBeCloseTo(1 / (0.997 * 0.998 * 0.999), 3);
    expect([chained.value.routeTypeByCoinId.get("a"), chained.value.hopDepthByCoinId.get("a")]).toEqual(["chained-hop", 2]);
  });

  it("unwraps ERC-4626 trusted-wrapper hops on the pinned block and fails closed on vault or market-vs-NAV guards", async () => {
    const dola = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "dola-inverse-finance")!;
    const usde = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "usde-ethena")!;
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(a === dola.poolAddress ? 1_279_128_000_000_000_000n : U18));
    const sell = [1_484_809n * U18, 13_608_575n * U18, 78_143_900_000_000_000_000n, 39_060_100_000_000_000_000_000n].map(hexWord);
    const okV = [hexWord("0x4c9edd5852cd905f086c759e8383e09bff1e68b3"), hexWord(18), hexWord(1_265_414_910_420_466_400n), hexWord(U18), hexWord(U18)];
    const run = (vault: string[] | null, marks?: typeof SUSDE_MARK, route = dola) => {
      mockRpcBatch.mockResolvedValueOnce(sell).mockResolvedValueOnce(vault);
      return fetchCurveOnchainPrices([route, usde], PAR_MARK, undefined, undefined, marks);
    };
    const ok = await run(okV, SUSDE_MARK);
    expect(ok.value.prices.get(dola.stablecoinId)).toBeCloseTo(1.2654149104204664 / 1.279128, 5);
    expect([ok.value.routeTypeByCoinId.get(dola.stablecoinId), ok.value.hopDepthByCoinId.get(dola.stablecoinId), ok.value.pricePoolKeysByCoinId.get(dola.stablecoinId)])
      .toEqual(["trusted-wrapper", 1, [`ethereum:${dola.poolAddress.toLowerCase()}`, `ethereum:${usde.poolAddress.toLowerCase()}`]]);
    for (const [patch, idx] of [[hexWord(1), 0], [hexWord(6), 1], [hexWord(6n * U18), 2], [hexWord(0), 3]] as const) {
      const bad = [...okV]; bad[idx] = patch;
      expect((await run(bad, SUSDE_MARK)).value.prices.has(dola.stablecoinId)).toBe(false);
    }
    for (const [v, m, r] of [
      [null, SUSDE_MARK, dola],
      [okV, undefined, dola],
      [okV, new Map([["susde-ethena", { price: 1.24, observedAt: FRESH_BLOCK_TIMESTAMP }]]), dola],
      [okV, new Map([["susde-ethena", { price: 1.265, observedAt: FRESH_BLOCK_TIMESTAMP - 901 }]]), dola],
      [okV, SUSDE_MARK, { ...dola, routeType: "one-hop" as const }],
    ] as const) expect((await run(v, m, r)).value.prices.has(dola.stablecoinId)).toBe(false);
  });

  it("stamps each priced coin with the block timestamp as observedAt", async () => {
    mockEvmCall.mockResolvedValue(hexWord(999000));
    const { kind, value } = await fetchCurveOnchainPrices([makeCurveConfig(), makeCurveConfig({ stablecoinId: "usdc-usd-coin", inputIndex: 0, outputIndex: 1 })], PAR_MARK);
    expect([kind, value.observedAtByCoinId.get("usdt-tether"), value.observedAtByCoinId.get("usdc-usd-coin"), mockBlockNumber.mock.calls.length, mockBlockTimestamp.mock.calls.length])
      .toEqual(["ok", FRESH_BLOCK_TIMESTAMP, FRESH_BLOCK_TIMESTAMP, 1, 1]);
  });

  it.each([[300, "ok", 1], [301, "upstream-error", 0]] as const)("applies the block freshness cutoff at age %s", async (age, kind, size) => {
    mockBlockTimestamp.mockResolvedValue(1_800_000_000 - age);
    mockEvmCall.mockResolvedValue(hexWord(1_000_000));
    const { kind: k, value } = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
    expect([k, value.prices.size]).toEqual([kind, size]);
    if (age === 300) expect(value.prices.get("usdt-tether")).toBe(1);
  });

  it.each([
    ["missing block", () => Promise.resolve(null), FRESH_BLOCK_TIMESTAMP],
    ["rejected read", () => Promise.reject<null>(new Error("rpc broke")), FRESH_BLOCK_TIMESTAMP],
    ["stale block", () => Promise.resolve(FRESH_BLOCK_NUMBER), 1_799_999_699],
  ] as const)("skips only the failing chain and hops through it: %s", async (_label, baseBlock, baseTimestamp) => {
    mockBlockNumber.mockImplementation(async (chain) => chain === "base" ? baseBlock() : FRESH_BLOCK_NUMBER);
    mockBlockTimestamp.mockImplementation(async (chain) => chain === "base" ? baseTimestamp : FRESH_BLOCK_TIMESTAMP);
    mockEvmCall.mockResolvedValue(hexWord(1_000_000));
    const outcome = await fetchCurveOnchainPrices([
      makeCurveConfig(), makeCurveConfig({ stablecoinId: "on-base", chain: "base" }),
      makeCurveConfig({ stablecoinId: "via-base", hop: { viaStablecoinId: "on-base" } }),
    ], PAR_MARK);
    expect(outcome.kind).toBe("ok");
    expect([...outcome.value.prices.keys()]).toEqual(["usdt-tether"]);
    expect(Object.keys(outcome.value.unavailableChains!)).toEqual(["base"]);
    expect(mockEvmCall.mock.calls.every(([chain]) => chain === "ethereum")).toBe(true);
  });

  it("settles every chain's block read before rethrowing a caller abort", async () => {
    let settleBase!: (value: number) => void;
    const controller = new AbortController();
    mockBlockNumber.mockImplementation((chain) => chain === "ethereum"
      ? Promise.reject(new Error("rpc aborted"))
      : new Promise<number>((resolve) => { settleBase = resolve; }));
    let rejected = false;
    const pending = fetchCurveOnchainPrices([makeCurveConfig(), makeCurveConfig({ chain: "base" })], PAR_MARK, controller.signal)
      .catch((error: unknown) => { rejected = true; throw error; });
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejected).toBe(false);
    settleBase(FRESH_BLOCK_NUMBER);
    await expect(pending).rejects.toThrow("rpc aborted");
  });

  it.each([[undefined, "0x5e0d443f"], ["int128", "0x5e0d443f"], ["uint256", "0x556d6e9f"]] as const)(
    "quotes both sides through the pool's %s index ABI", async (indexAbi, selector) => {
      mockEvmCall.mockResolvedValue(hexWord(U18));
      mockRpcBatch.mockResolvedValue([10n ** 11n, 10n ** 24n, 10n ** 9n, 10n ** 10n].map(hexWord));
      expect((await fetchCurveOnchainPrices([makeCurveConfig({ indexAbi, outputDecimals: 18, sellGuard: guardedSellConfig })], PAR_MARK)).value.prices.get("usdt-tether")).toBe(1);
      expect([mockEvmCall.mock.calls[0]![2], ...mockRpcBatch.mock.calls[0]![1].slice(2).map(({ params }) => (params[0] as { data: string }).data)].map((d) => d.slice(0, 10))).toEqual([selector, selector, selector]);
    },
  );
});

describe("fetchCurveOracleEma", () => {
  beforeEach(() => { for (const f of [fetchEvmBlockNumber, fetchEvmBlockTimestamp, fetchEvmUint256AtBlock]) vi.mocked(f).mockReset(); });
  it("prices within bounds and rejects out-of-range or missing RPC values", async () => {
    for (const [raw, price] of [[U18, 1], [9_999_000_000_000_000_000n, 9.999]] as const) {
      vi.mocked(fetchEvmBlockNumber).mockResolvedValue(200); vi.mocked(fetchEvmBlockTimestamp).mockResolvedValue(1_700_000_000); vi.mocked(fetchEvmUint256AtBlock).mockResolvedValue(raw);
      expect(await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map())).toEqual({ price, blockNumber: 200, blockTimestamp: 1_700_000_000 });
    }
    for (const [b, raw, ts] of [[200, 10n * U18, 1_700_000_000], [200, 0n, 1_700_000_000], [200, null, 1_700_000_000], [200, U18, null], [null, U18, 1_700_000_000]] as const) {
      vi.mocked(fetchEvmBlockNumber).mockResolvedValue(b); vi.mocked(fetchEvmUint256AtBlock).mockResolvedValue(raw); vi.mocked(fetchEvmBlockTimestamp).mockResolvedValue(ts);
      expect(await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map())).toBeNull();
    }
  });
});
