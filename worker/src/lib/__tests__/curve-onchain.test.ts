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

  it("preserves all post-A19 RPC calldata, pinned blocks and route clocks", async () => {
    const baselineRoutes: CurvePoolConfig[] = curveExpandedPostA19.routes.filter((route) => route.stablecoinId !== "pmusd-precious-metals" && route.stablecoinId !== "nusd-neutrl")
      .map((route) => ({ ...route, terminalQuoteAsset: "USDC" }));
    const baselineByPool = new Map(baselineRoutes.map((r) => [`${r.poolAddress}:${r.outputIndex}`, r]));
    mockEvmCall.mockImplementation(async (_chain, address, calldata) => {
      const outIdx = Number(BigInt(`0x${calldata.slice(74, 138)}`));
      const route = baselineByPool.get(`${address}:${outIdx}`) ?? CURVE_POOL_CONFIGS.find((c) => c.poolAddress === address)!;
      return hexWord((route.outputDecimals === 2 ? 100n : 1n) * 10n ** BigInt(route.outputDecimals));
    });
    const baseline = await fetchCurveOnchainPrices(baselineRoutes, PAR_MARK);
    const baselineCalls = [...mockEvmCall.mock.calls];
    mockEvmCall.mockClear();
    mockRpcBatch.mockImplementation(async (_chain, calls) => {
      if (calls.length === 5) {
        return [hexWord("0x4c9edd5852cd905f086c759e8383e09bff1e68b3"), hexWord(18), hexWord(1_265_000_000_000_000_000n), hexWord(U18), hexWord(U18)];
      }
      const to = ((calls[0]?.params?.[0] as { to?: string } | undefined)?.to ?? "").toLowerCase();
      const route = CURVE_POOL_CONFIGS.find((c) => c.poolAddress.toLowerCase() === to);
      const inScale = 10n ** BigInt(route?.inputDecimals ?? 18);
      return [hexWord(1_000_000n * inScale), hexWord(1_000_000n * U18), hexWord(100n * inScale), hexWord(50_000n * inScale)];
    });
    const matching = await fetchCurveOnchainPrices(
      CURVE_POOL_CONFIGS.filter((c) => baselineByPool.has(`${c.poolAddress}:${c.outputIndex}`)), PAR_MARK,
    );
    expect(baseline.kind).toBe("ok");
    expect(baseline.value.prices.size).toBe(baselineRoutes.length);
    expect(mockEvmCall.mock.calls).toStrictEqual(baselineCalls);
    expect(matching).toStrictEqual(baseline);
    const full = await fetchCurveOnchainPrices(CURVE_POOL_CONFIGS, PAR_MARK);
    expect(full.kind).toBe("ok");
    expect(full.value.prices.size).toBe(CURVE_POOL_CONFIGS.length);
    expect(full.value.sellGuardRejections).toEqual([]);
    expect([...full.value.observedAtByCoinId.values()]).toEqual(Array(CURVE_POOL_CONFIGS.length).fill(FRESH_BLOCK_TIMESTAMP));
  });

  it("keeps audited Curve route configs explicit and uniquely keyed per route", () => {
    const keys = CURVE_POOL_CONFIGS.map((c) => `${c.stablecoinId}:${c.chain}:${c.poolAddress.toLowerCase()}:${c.inputIndex}:${c.outputIndex}`);
    expect(new Set(keys).size).toBe(keys.length);
    const upstream = configuredPrimaryUpstreamKeys("alusd-alchemix");
    for (const k of [
      "ethereum:0x17f9682c9cd1a448b31c0428f1d0783ed13a9fa3",
      "ethereum:0x13e12bb0e6a2f1a3d6901a59a9d585e89a6243e1",
      "ethereum:0x4dece678ceceb27446b35c672dc7d61f30bad69e",
      "venue:bitstamp",
    ]) expect(upstream.has(k)).toBe(true);
  });

  const guardedSellConfig = { minSellDepthQuoteTokens: 25_000, minSellInputBalanceTokens: 100_000, smallQuoteTokens: 1_000, impactQuoteTokens: 10_000 };
  const makeGuardedRoutes = (): [CurvePoolConfig, CurvePoolConfig] => [
    makeCurveConfig({
      stablecoinId: "guarded-usd", poolAddress: "0xEcb0F0d68C19BdAaDAEbE24f6752A4Db34e2c2cb",
      outputIndex: 0, inputDecimals: 18, outputDecimals: 18, hop: { viaStablecoinId: "crvusd-curve" }, routeType: "one-hop", sellGuard: guardedSellConfig,
    }),
    makeCurveConfig({
      stablecoinId: "guarded-usd", poolAddress: "0xBf5047039F2980C21eB5692c790BAd8A9533b900",
      outputIndex: 0, inputDecimals: 18, outputDecimals: 18, hop: { viaStablecoinId: "frxusd-frax" }, routeType: "chained-hop", maxHopDepth: 2, sellGuard: guardedSellConfig,
    }),
  ];

  it.each([
    [70_123, 3_501_403, 407, 3_948, true, null],
    [10_000, 3_501_403, 407, 3_948, false, "insufficient-sell-depth"],
    [70_123, 50_000, 407, 3_948, false, "input-balance"],
    [70_123, 3_501_403, 407, 3_700, false, "impact"],
    [null, 0, 0, 0, false, "rpc"],
  ] as const)("guarded route sellGuard (%s/%s/%s/%s -> %s, %s)", async (quoteDepth, inputBal, smallOut, impactOut, accepted, reason) => {
    const [guarded] = makeGuardedRoutes();
    const crvusd = CURVE_POOL_CONFIGS.find(({ stablecoinId }) => stablecoinId === "crvusd-curve")!;
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(a === guarded.poolAddress ? 2_444_903_644_452_049_000n : U18));
    mockRpcBatch.mockResolvedValue(quoteDepth === null ? [hexWord(70_123n * U18), "0x", hexWord(407n * U18), hexWord(3_948n * U18)]
      : [quoteDepth, inputBal, smallOut, impactOut].map((v) => hexWord(BigInt(v) * U18)));
    const outcome = await fetchCurveOnchainPrices([guarded, crvusd], PAR_MARK);
    expect(outcome.value.prices.has(guarded.stablecoinId)).toBe(accepted);
    expect(outcome.value.prices.get(crvusd.stablecoinId)).toBe(1);
    expect(mockRpcBatch.mock.calls[0]?.[1].map(({ params }) => params[1])).toEqual(Array(4).fill("0x121eac0"));
    expect(outcome.value.sellGuardRejections).toEqual(reason
      ? [expect.objectContaining({ stablecoinId: guarded.stablecoinId, poolAddress: guarded.poolAddress, reason })] : []);
  });

  it("combines passing guarded routes via exit-depth weighted median, oldest clock, and unioned pool lineage", async () => {
    const guardedRoutes = makeGuardedRoutes();
    const crvusd = CURVE_POOL_CONFIGS.find(({ stablecoinId }) => stablecoinId === "crvusd-curve")!;
    const frxusd = { ...CURVE_POOL_CONFIGS.find(({ stablecoinId }) => stablecoinId === "frxusd-frax")!, chain: "arbitrum" };
    mockBlockNumber.mockImplementation(async (c) => (c === "ethereum" ? 100 : 200));
    mockBlockTimestamp.mockImplementation(async (c) => (c === "ethereum" ? 1_799_999_980 : 1_799_999_850));
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(
      a === guardedRoutes[0].poolAddress ? 2_444_987_775_061_124_694n
        : a === guardedRoutes[1].poolAddress ? 2_450_980_392_156_862_745n : U18));
    const batch = (q: number, inp: number, sm: number, imp: number) => [q, inp, sm, imp].map((v) => hexWord(BigInt(v) * U18));
    mockRpcBatch.mockResolvedValueOnce(batch(70_123, 3_501_403, 407, 3_948)).mockResolvedValueOnce(batch(65_177, 3_262_285, 406, 3_928));
    const both = await fetchCurveOnchainPrices([...guardedRoutes, crvusd, frxusd], PAR_MARK);
    expect(both.value.prices.get("guarded-usd")).toBeCloseTo(0.409, 3);
    expect(both.value.observedAtByCoinId.get("guarded-usd")).toBe(1_799_999_850);
    expect(both.value.routeTypeByCoinId.get("guarded-usd")).toBe("chained-hop");
    expect(both.value.hopDepthByCoinId.get("guarded-usd")).toBe(2);
    expect(both.value.pricePoolKeysByCoinId.get("guarded-usd")).toEqual([
      `ethereum:${guardedRoutes[0].poolAddress.toLowerCase()}`, `ethereum:${crvusd.poolAddress.toLowerCase()}`,
      `ethereum:${guardedRoutes[1].poolAddress.toLowerCase()}`, `arbitrum:${frxusd.poolAddress.toLowerCase()}`,
    ]);
    mockRpcBatch.mockResolvedValueOnce(batch(10_000, 3_501_403, 407, 3_948)).mockResolvedValueOnce(batch(65_177, 3_262_285, 406, 3_928));
    const oneLeft = await fetchCurveOnchainPrices([...guardedRoutes, crvusd, frxusd], PAR_MARK);
    expect(oneLeft.value.prices.get("guarded-usd")).toBeCloseTo(0.408, 3);
    expect(oneLeft.value.sellGuardRejections).toEqual([expect.objectContaining({
      poolAddress: guardedRoutes[0].poolAddress, reason: "insufficient-sell-depth",
    })]);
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
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], mark);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(mockEvmCall).not.toHaveBeenCalled();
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
    const usd1 = CURVE_POOL_CONFIGS.find((config) => config.stablecoinId === "usd1-world-liberty-financial")!;
    expect(usd1).toMatchObject({
      poolAddress: "0xC09e82f81Cb811DB0922dD48206fc2e212322caf",
      inputIndex: 1, outputIndex: 0, inputDecimals: 6, outputDecimals: 18, useUnderlying: true,
    });
    // Pinned 2026-12-07 at Ethereum block 26574613: 1 USDC quotes 1.001003134504998648e18 USD1.
    mockEvmCall.mockResolvedValue(hexWord("1001003134504998648"));
    const outcome = await fetchCurveOnchainPrices([usd1], PAR_MARK);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("usd1-world-liberty-financial")).toBeCloseTo(1 / 1.0010031345049986, 10);
    expect(outcome.value.observedAtByCoinId.get("usd1-world-liberty-financial")).toBe(FRESH_BLOCK_TIMESTAMP);
    expect(outcome.value.routeTypeByCoinId.get("usd1-world-liberty-financial")).toBe("direct");
    expect(outcome.value.hopDepthByCoinId.get("usd1-world-liberty-financial")).toBe(0);
    // The USDC/USDT base pool is not a configured route, so no pool lineage key is published.
    expect(outcome.value.pricePoolKeysByCoinId.has("usd1-world-liberty-financial")).toBe(false);
    const [chain, address, calldata, blockNumber] = mockEvmCall.mock.calls[0]!;
    expect([chain, address, blockNumber]).toEqual(["ethereum", usd1.poolAddress, FRESH_BLOCK_NUMBER]);
    expect((calldata as string).startsWith("0x07211ef7")).toBe(true);
    expect(BigInt(`0x${(calldata as string).slice(10, 74)}`)).toBe(1n);
    expect(BigInt(`0x${(calldata as string).slice(74, 138)}`)).toBe(0n);
    expect(BigInt(`0x${(calldata as string).slice(138, 202)}`)).toBe(10n ** 6n);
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

  it.each(["usat-tether", "usdq-quantoz"])(
    "converts the authored %s USDT ratio to USD and preserves the older parent clock", async (id) => {
      const target = CURVE_POOL_CONFIGS.find((config) => config.stablecoinId === id)!;
      const usdt = { ...CURVE_POOL_CONFIGS.find((config) => config.stablecoinId === "usdt-tether")!, chain: "arbitrum" };
      mockBlockTimestamp.mockImplementation(async (chain) => chain === "arbitrum" ? 1_799_999_800 : 1_799_999_980);
      mockEvmCall.mockImplementation(async (_chain, address) => hexWord(
        address === target.poolAddress ? 10n ** BigInt(target.outputDecimals) : 1_020_000n,
      ));
      const outcome = await fetchCurveOnchainPrices([target, usdt], { price: 0.87, observedAt: 1_799_999_750 });
      expect(outcome.value.prices.get(id)).toBeCloseTo(0.87 / 1.02, 8);
      expect(outcome.value.pricePoolKeysByCoinId.get(id)).toEqual([
        `ethereum:${target.poolAddress.toLowerCase()}`, `arbitrum:${usdt.poolAddress.toLowerCase()}`,
      ]);
      expect(outcome.value.routeTypeByCoinId.get(id)).toBe("one-hop");
      expect(outcome.value.hopDepthByCoinId.get(id)).toBe(1);
      expect(outcome.value.observedAtByCoinId.get(id)).toBe(1_799_999_750);
    },
  );

  it.each(["missing", "stale"] as const)("withholds USDT-reference quotes when USDT is %s", async (dependency) => {
    const targets = CURVE_POOL_CONFIGS.filter((config) => ["usat-tether", "usdq-quantoz"].includes(config.stablecoinId));
    const usdt = { ...CURVE_POOL_CONFIGS.find((config) => config.stablecoinId === "usdt-tether")!, chain: "arbitrum" };
    mockBlockTimestamp.mockImplementation(async (chain) => chain === "arbitrum" ? 1_799_999_699 : 1_799_999_980);
    mockEvmCall.mockImplementation(async (_chain, address) => {
      const config = targets.find((target) => target.poolAddress === address) ?? usdt;
      return hexWord(10n ** BigInt(config.outputDecimals));
    });
    const outcome = await fetchCurveOnchainPrices(dependency === "missing" ? targets : [...targets, usdt], PAR_MARK);
    expect(outcome.value.prices.size).toBe(0);
  });

  it("pins each cross-chain hop and propagates the older dependency timestamp", async () => {
    mockBlockNumber.mockImplementation(async (chain) => chain === "ethereum" ? 100 : 200);
    mockBlockTimestamp.mockImplementation(async (chain) => chain === "ethereum" ? 1_799_999_800 : 1_799_999_980);
    const via = makeCurveConfig({ stablecoinId: "via", chain: "ethereum" });
    const dependent = makeCurveConfig({
      stablecoinId: "dependent", chain: "arbitrum",
      poolAddress: "0x0000000000000000000000000000000000000002",
      hop: { viaStablecoinId: "via" },
    });
    mockEvmCall.mockResolvedValue(hexWord(1_000_000));
    const outcome = await fetchCurveOnchainPrices([dependent, via], PAR_MARK);
    expect([...outcome.value.prices]).toEqual([["dependent", 1], ["via", 1]]);
    expect([...outcome.value.observedAtByCoinId]).toEqual([["dependent", 1_799_999_800], ["via", 1_799_999_800]]);
    expect(mockEvmCall.mock.calls.map(([chain, target, , block]) => [chain, target, block]))
      .toEqual([["arbitrum", dependent.poolAddress, 200], ["ethereum", via.poolAddress, 100]]);
    expect(mockBlockTimestamp.mock.calls.map(([chain, block]) => [chain, block])).toEqual([["arbitrum", 200], ["ethereum", 100]]);
  });

  it("excludes hop coin when via-token RPC fails", async () => {
    mockEvmCall.mockResolvedValueOnce(null).mockResolvedValueOnce(hexWord("998000000000000000"));
    const outcome = await fetchCurveOnchainPrices([crvusdHopBase, ghoHop], PAR_MARK);
    expect(outcome.value.prices.has("crvusd-curve")).toBe(false);
    expect(outcome.value.prices.has("gho-aave")).toBe(false);
  });

  it("truncates oversized Vyper return data to first uint256 word", async () => {
    const vyperHex = (`0x${hexWord("984321781412057132").slice(2)}00000002${"0".repeat(120)}000f4240${"0".repeat(56)}`) as `0x${string}`;
    expect(vyperHex.length).toBeGreaterThan(66);
    mockEvmCall.mockResolvedValue(vyperHex);
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig({
      stablecoinId: "lusd-liquity", poolAddress: "0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA",
      inputIndex: 2, outputIndex: 0, outputDecimals: 18, useUnderlying: true,
    })], PAR_MARK);
    expect(outcome.value.prices.get("lusd-liquity")).toBeCloseTo(1.016, 2);
  });

  it("returns upstream-error outcome when every RPC call throws", async () => {
    mockEvmCall.mockRejectedValue(new Error("network down"));
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
  });

  it("returns ok with partial=true when some pools throw but others succeed", async () => {
    mockEvmCall.mockResolvedValueOnce(hexWord(999000)).mockRejectedValueOnce(new Error("rpc broke"));
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig(), makeCurveConfig({ stablecoinId: "usdc-usd-coin", inputIndex: 0, outputIndex: 1 })], PAR_MARK);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.size).toBe(1);
    expect(outcome.value.prices.get("usdt-tether")).toBeCloseTo(1.001, 3);
  });

  const hopToken = (id: string, n: number, extra: Partial<CurvePoolConfig> = {}) => makeCurveConfig({
    stablecoinId: id, poolAddress: addr(n), inputIndex: 0, outputIndex: 1, inputDecimals: 18, outputDecimals: 18, ...extra,
  });

  it("excludes chained hops unless the dependent config explicitly opts in", async () => {
    mockEvmCall.mockResolvedValue(hexWord(U18));
    const outcome = await fetchCurveOnchainPrices([
      hopToken("token-c", 3), hopToken("token-b", 2, { hop: { viaStablecoinId: "token-c" } }), hopToken("token-a", 1, { hop: { viaStablecoinId: "token-b" } }),
    ], PAR_MARK);
    expect(outcome.value.prices.has("token-b")).toBe(true);
    expect(outcome.value.prices.has("token-a")).toBe(false);
  });

  it("resolves chained hops when maxHopDepth explicitly allows them", async () => {
    mockEvmCall.mockResolvedValueOnce(hexWord("997000000000000000")).mockResolvedValueOnce(hexWord("998000000000000000")).mockResolvedValueOnce(hexWord("999000000000000000"));
    const outcome = await fetchCurveOnchainPrices([
      hopToken("token-a", 1, { hop: { viaStablecoinId: "token-b" }, routeType: "chained-hop", maxHopDepth: 2 }),
      hopToken("token-b", 2, { hop: { viaStablecoinId: "token-c" } }), hopToken("token-c", 3),
    ], PAR_MARK);
    expect(outcome.value.prices.get("token-a")).toBeCloseTo((1 / 0.997) * (1 / 0.998) * (1 / 0.999), 3);
    expect(outcome.value.routeTypeByCoinId.get("token-a")).toBe("chained-hop");
    expect(outcome.value.hopDepthByCoinId.get("token-a")).toBe(2);
  });

  it("fails closed when hop configs form a cycle", async () => {
    mockEvmCall.mockResolvedValue(hexWord(U18));
    const outcome = await fetchCurveOnchainPrices([
      hopToken("token-a", 1, { hop: { viaStablecoinId: "token-b" }, routeType: "chained-hop", maxHopDepth: 2 }),
      hopToken("token-b", 2, { hop: { viaStablecoinId: "token-a" }, routeType: "chained-hop", maxHopDepth: 2 }),
    ], PAR_MARK);
    expect(outcome.kind).toBe("no-data");
    expect(outcome.value.prices.size).toBe(0);
  });

  it("fails closed when a hop references a missing via config", async () => {
    mockEvmCall.mockResolvedValue(hexWord(U18));
    const outcome = await fetchCurveOnchainPrices([hopToken("token-a", 1, { hop: { viaStablecoinId: "token-b" } })], PAR_MARK);
    expect(outcome.kind).toBe("no-data");
    expect(outcome.value.prices.has("token-a")).toBe(false);
  });

  it("emits route metadata for explicit trusted-wrapper routes", async () => {
    mockEvmCall.mockResolvedValue(hexWord(U18));
    const outcome = await fetchCurveOnchainPrices([hopToken("wrapper-token", 1, { routeType: "trusted-wrapper" })], PAR_MARK);
    expect(outcome.value.prices.get("wrapper-token")).toBe(1);
    expect(outcome.value.routeTypeByCoinId.get("wrapper-token")).toBe("trusted-wrapper");
    expect(outcome.value.hopDepthByCoinId.get("wrapper-token")).toBe(0);
  });

  it("unwraps ERC-4626 trusted-wrapper hops on the pinned block and fails closed", async () => {
    const dola = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "dola-inverse-finance")!;
    const usde = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "usde-ethena")!;
    mockEvmCall.mockImplementation(async (_c, a) => hexWord(a === dola.poolAddress ? 1_279_128_000_000_000_000n : U18));
    const sell = [1_484_809n * U18, 13_608_575n * U18, 78_143_900_000_000_000_000n, 39_060_100_000_000_000_000_000n].map(hexWord);
    const okVault = [hexWord("0x4c9edd5852cd905f086c759e8383e09bff1e68b3"), hexWord(18), hexWord(1_265_414_910_420_466_400n), hexWord(U18), hexWord(U18)];
    mockRpcBatch.mockResolvedValueOnce(sell).mockResolvedValueOnce(okVault);
    const ok = await fetchCurveOnchainPrices([dola, usde], PAR_MARK);
    expect(ok.value.prices.get("dola-inverse-finance")).toBeCloseTo(1.2654149104204664 / 1.279128, 5);
    expect([ok.value.routeTypeByCoinId.get("dola-inverse-finance"), ok.value.hopDepthByCoinId.get("dola-inverse-finance")]).toEqual(["trusted-wrapper", 1]);
    expect(ok.value.pricePoolKeysByCoinId.get("dola-inverse-finance")).toEqual([`ethereum:${dola.poolAddress.toLowerCase()}`, `ethereum:${usde.poolAddress.toLowerCase()}`]);
    for (const bad of [[hexWord(1), ...okVault.slice(1)], [okVault[0], hexWord(6), ...okVault.slice(2)], [...okVault.slice(0, 2), hexWord(6n * U18), ...okVault.slice(3)], [...okVault.slice(0, 3), hexWord(0), okVault[4]], null]) {
      mockRpcBatch.mockResolvedValueOnce(sell).mockResolvedValueOnce(bad);
      expect((await fetchCurveOnchainPrices([dola, usde], PAR_MARK)).value.prices.has("dola-inverse-finance")).toBe(false);
    }
    mockRpcBatch.mockResolvedValueOnce(sell).mockResolvedValueOnce(okVault);
    expect((await fetchCurveOnchainPrices([{ ...dola, routeType: "one-hop" }, usde], PAR_MARK)).value.prices.has("dola-inverse-finance")).toBe(false);
  });

  it("stamps each priced coin with the block timestamp as observedAt", async () => {
    mockEvmCall.mockResolvedValue(hexWord(999000));
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig(), makeCurveConfig({ stablecoinId: "usdc-usd-coin", inputIndex: 0, outputIndex: 1 })], PAR_MARK);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.observedAtByCoinId.get("usdt-tether")).toBe(FRESH_BLOCK_TIMESTAMP);
    expect(outcome.value.observedAtByCoinId.get("usdc-usd-coin")).toBe(FRESH_BLOCK_TIMESTAMP);
    expect(mockBlockNumber).toHaveBeenCalledTimes(1);
    expect(mockBlockTimestamp).toHaveBeenCalledTimes(1);
  });

  it.each([[300, "ok", 1], [301, "upstream-error", 0]] as const)(
    "applies the block freshness cutoff at age %s", async (age, kind, size) => {
      mockBlockTimestamp.mockResolvedValue(1_800_000_000 - age);
      mockEvmCall.mockResolvedValue(hexWord(1_000_000));
      const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
      expect(outcome.kind).toBe(kind);
      expect(outcome.value.prices.size).toBe(size);
      if (age === 300) expect(outcome.value.prices.get("usdt-tether")).toBe(1);
    },
  );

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
      const config = makeCurveConfig({ indexAbi, outputDecimals: 18, sellGuard: guardedSellConfig });
      expect((await fetchCurveOnchainPrices([config], PAR_MARK)).value.prices.get("usdt-tether")).toBe(1);
      const sells = mockRpcBatch.mock.calls[0]![1].slice(2).map(({ params }) => (params[0] as { data: string }).data);
      expect([mockEvmCall.mock.calls[0]![2], ...sells].map((data) => data.slice(0, 10))).toEqual([selector, selector, selector]);
    },
  );

  it("returns upstream-error when block number RPC fails", async () => {
    mockBlockNumber.mockResolvedValue(null);
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(mockEvmCall).not.toHaveBeenCalled();
  });
});

describe("fetchCurveOracleEma", () => {
  beforeEach(() => {
    vi.mocked(fetchEvmBlockNumber).mockReset();
    vi.mocked(fetchEvmBlockTimestamp).mockReset();
    vi.mocked(fetchEvmUint256AtBlock).mockReset();
  });

  it.each([
    ["returns price + block metadata when all calls succeed", BigInt(1) * BigInt(1e18), 1],
    ["accepts an EMA price just below the upper bound", 9_999_000_000_000_000_000n, 9.999],
  ] as const)("%s", async (_title, raw, price) => {
    vi.mocked(fetchEvmBlockNumber).mockResolvedValue(200);
    vi.mocked(fetchEvmBlockTimestamp).mockResolvedValue(1_700_000_000);
    vi.mocked(fetchEvmUint256AtBlock).mockResolvedValue(raw);
    const result = await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map());
    expect(result).toEqual({ price, blockNumber: 200, blockTimestamp: 1_700_000_000 });
  });

  it("rejects the exact EMA bounds and missing RPC values", async () => {
    vi.mocked(fetchEvmBlockNumber).mockResolvedValue(200);
    for (const [raw, timestamp] of [[10n * 10n ** 18n, 1_700_000_000], [0n, 1_700_000_000], [null, 1_700_000_000], [10n ** 18n, null]] as const) {
      vi.mocked(fetchEvmUint256AtBlock).mockResolvedValue(raw);
      vi.mocked(fetchEvmBlockTimestamp).mockResolvedValue(timestamp);
      expect(await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map())).toBeNull();
    }
  });

  it("returns null when block number unavailable", async () => {
    vi.mocked(fetchEvmBlockNumber).mockResolvedValue(null);
    const result = await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map());
    expect(result).toBeNull();
  });
});
