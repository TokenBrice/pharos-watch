import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CURVE_POOL_CONFIGS, type CurvePoolConfig } from "@shared/lib/curve-pool-configs";
import { fetchCurveOnchainPrices, fetchCurveOracleEma, type CurveAnchorMarks } from "../curve-onchain";
import { configuredPrimaryUpstreamKeys } from "../dex-liquidity-price-lineage";
import {
  fetchEvmBlockHeader,
  fetchEvmBlockNumber,
  fetchEvmBlockTimestamp,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmUint256AtBlock,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "../evm-rpc";

vi.mock("../evm-rpc", () => ({
  fetchEvmBlockHeader: vi.fn(),
  fetchEvmBlockNumber: vi.fn(),
  fetchEvmBlockTimestamp: vi.fn(),
  fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
  fetchEvmUint256AtBlock: vi.fn(),
}));

const mockBlockNumber = vi.mocked(fetchEvmBlockNumber);
const mockBlockHeader = vi.mocked(fetchEvmBlockHeader);
const mockBlockTimestamp = vi.mocked(fetchEvmBlockTimestamp);
const mockMulticall3 = vi.mocked(fetchEvmMulticall3Aggregate3AtBlock);

const FRESH_BLOCK_NUMBER = 19_000_000;
const FRESH_BLOCK_HASH = `0x${"ab".repeat(32)}` as const;
const NOW = 1_800_000_000_000;
const FRESH_BLOCK_TIMESTAMP = 1_799_999_970;
const PAR_MARK = { price: 1, observedAt: NOW / 1000, venueKey: "venue:bitstamp" };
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

function decodeCallDx(callData: string): bigint {
  return BigInt(`0x${callData.slice(138, 202)}`);
}

function decodeCallIndices(callData: string): [number, number] {
  return [Number(BigInt(`0x${callData.slice(10, 74)}`)), Number(BigInt(`0x${callData.slice(74, 138)}`))];
}

function mockHealthyMulticall(
  configs: readonly CurvePoolConfig[],
  options?: {
    priceByPool?: Record<string, { buyPrice?: number; sellSmallPrice?: number; sellImpactPrice?: number }>;
    quoteBalRawByPool?: Record<string, bigint | `0x${string}`>;
    inputBalRawByPool?: Record<string, bigint | `0x${string}`>;
    rawResultOverride?: (call: EvmMulticall3Call) => EvmMulticall3Result | undefined;
  },
): void {
  const byPoolAndOut = new Map<string, CurvePoolConfig>();
  const byPool = new Map<string, CurvePoolConfig>();
  for (const cfg of configs) {
    byPoolAndOut.set(`${cfg.poolAddress.toLowerCase()}:${cfg.outputIndex}`, cfg);
    byPool.set(cfg.poolAddress.toLowerCase(), cfg);
  }
  mockMulticall3.mockImplementation(async (_chain, calls) =>
    calls.map((call): EvmMulticall3Result => {
      const override = options?.rawResultOverride?.(call);
      if (override) return override;
      const target = call.target.toLowerCase();
      const selector = call.callData.slice(0, 10);
      if (selector === "0x4903b0d1") {
        const idx = Number(BigInt(`0x${call.callData.slice(10, 74)}`));
        const cfg = configs.find((c) => c.poolAddress.toLowerCase() === target && (c.inputIndex === idx || c.outputIndex === idx))
          ?? byPool.get(target)!;
        const isQuote = idx === cfg.inputIndex;
        const custom = isQuote ? options?.quoteBalRawByPool?.[target] : options?.inputBalRawByPool?.[target];
        if (typeof custom === "string") return { label: call.label, success: true, returnData: custom };
        const dec = isQuote ? cfg.inputDecimals : cfg.outputDecimals;
        const raw = custom ?? (1_000_000n * 10n ** BigInt(dec));
        return { label: call.label, success: true, returnData: hexWord(raw) };
      }
      const [i, j] = decodeCallIndices(call.callData);
      const dx = decodeCallDx(call.callData);
      const cfg = byPoolAndOut.get(`${target}:${j}`) ?? byPoolAndOut.get(`${target}:${i}`) ?? byPool.get(target)!;
      const custom = options?.priceByPool?.[target];
      const isBuy = i === cfg.inputIndex && j === cfg.outputIndex;
      if (isBuy) {
        const price = custom?.buyPrice ?? 1;
        const inputFloat = Number(dx) / 10 ** cfg.inputDecimals;
        const outFloat = inputFloat / price;
        return { label: call.label, success: true, returnData: hexWord(BigInt(Math.round(outFloat * 10 ** cfg.outputDecimals))) };
      }
      const isImpact = call.label.startsWith("sellImpact:");
      const sellPrice = (isImpact ? custom?.sellImpactPrice : custom?.sellSmallPrice) ?? custom?.buyPrice ?? 1;
      const sellTokens = Number(dx) / 10 ** cfg.outputDecimals;
      const outQuote = sellTokens * sellPrice;
      return { label: call.label, success: true, returnData: hexWord(BigInt(Math.round(outQuote * 10 ** cfg.inputDecimals))) };
    }),
  );
}

describe("fetchCurveOnchainPrices", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mockBlockNumber.mockResolvedValue(FRESH_BLOCK_NUMBER);
    mockBlockHeader.mockResolvedValue({ number: FRESH_BLOCK_NUMBER, timestamp: FRESH_BLOCK_TIMESTAMP, hash: FRESH_BLOCK_HASH });
    mockBlockTimestamp.mockResolvedValue(FRESH_BLOCK_TIMESTAMP);
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("batches all 46 CURVE_POOL_CONFIGS via Multicall3 with multi-anchor support and closing-block verification", async () => {
    const anchors: CurveAnchorMarks = {
      USDC: PAR_MARK,
      EURC: { price: 1.07, observedAt: NOW / 1000 - 15, venueKey: "venue:kraken" },
      PAXG: { price: 3_600, observedAt: NOW / 1000 - 20, venueKey: "venue:kraken" },
    };
    mockHealthyMulticall(CURVE_POOL_CONFIGS);
    const full = await fetchCurveOnchainPrices(CURVE_POOL_CONFIGS, PAR_MARK, undefined, undefined, anchors);
    expect(full.kind).toBe("ok");
    expect(full.value.prices.size).toBe(CURVE_POOL_CONFIGS.length);
    expect(full.value.sellGuardRejections).toEqual([]);
    expect(mockMulticall3).toHaveBeenCalled();
    expect(mockMulticall3.mock.calls.every(([, , , opts]) => opts?.multicallBatchSize === 24)).toBe(true);
    expect(full.value.prices.get("europ-schuman")).toBeCloseTo(1.07, 4);
    expect(full.value.anchorVenueKeysByCoinId?.get("europ-schuman")).toEqual(["venue:kraken"]);
    expect(full.value.prices.get("xaut-tether")).toBeCloseTo(3_600, 1);
    expect(full.value.anchorVenueKeysByCoinId?.get("xaut-tether")).toEqual(["venue:kraken"]);
    // 4 chains x 2 (opening + closing header verification)
    expect(mockBlockHeader).toHaveBeenCalledTimes(8);
  });

  it("keeps audited Curve route configs uniquely keyed and propagates dynamic anchor & metapool basePool keys", () => {
    const keys = CURVE_POOL_CONFIGS.map((c) => `${c.stablecoinId}:${c.chain}:${c.poolAddress.toLowerCase()}:${c.inputIndex}:${c.outputIndex}`);
    expect(new Set(keys).size).toBe(keys.length);
    const upstream = configuredPrimaryUpstreamKeys("alusd-alchemix", "venue:kraken");
    for (const k of [
      "ethereum:0x17f9682c9cd1a448b31c0428f1d0783ed13a9fa3",
      "ethereum:0x13e12bb0e6a2f1a3d6901a59a9d585e89a6243e1",
      "ethereum:0x4dece678ceceb27446b35c672dc7d61f30bad69e",
      "venue:kraken",
    ]) expect(upstream.has(k)).toBe(true);
    expect(upstream.has("venue:bitstamp")).toBe(false);
    const usd1Upstream = configuredPrimaryUpstreamKeys("usd1-world-liberty-financial");
    expect(usd1Upstream.has("ethereum:0xc09e82f81cb811db0922dd48206fc2e212322caf")).toBe(true);
    expect(usd1Upstream.has("ethereum:0x4f493b7de8aac7d55f71853688b1f7c8f0243c85")).toBe(true);
  });

  it.each([
    [30_000, 30_000, 1.0, 1.0, true, null],
    [10_000, 30_000, 1.0, 1.0, false, "insufficient-sell-depth"],
    [30_000, 10_000, 1.0, 1.0, false, "input-balance"],
    [30_000, 30_000, 1.0, 0.90, false, "impact"],
    [null, 30_000, 1.0, 1.0, false, "rpc"],
  ] as const)("enforces mandatory default sellGuard on non-metapool routes (%s/%s/%s/%s -> %s, %s)", async (quoteBal, inputBal, smallP, impP, accepted, reason) => {
    const route = makeCurveConfig({ stablecoinId: "default-guarded", poolAddress: addr(99) });
    mockHealthyMulticall([route], {
      priceByPool: { [route.poolAddress.toLowerCase()]: { buyPrice: 1, sellSmallPrice: smallP, sellImpactPrice: impP } },
      quoteBalRawByPool: { [route.poolAddress.toLowerCase()]: quoteBal == null ? "0x1234" : BigInt(quoteBal) * 10n ** 6n },
      inputBalRawByPool: { [route.poolAddress.toLowerCase()]: BigInt(inputBal) * 10n ** 6n },
    });
    const outcome = await fetchCurveOnchainPrices([route], PAR_MARK);
    expect(outcome.value.prices.has("default-guarded")).toBe(accepted);
    expect(outcome.value.sellGuardRejections).toEqual(
      reason ? [expect.objectContaining({ stablecoinId: "default-guarded", reason })] : [],
    );
  });

  it("scales default sellGuard probes cleanly for gold assets (xaut-tether) without BigInt overflow", async () => {
    const xaut = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "xaut-tether")!;
    mockHealthyMulticall([xaut], {
      // 53.5 PAXG (~$192K) and 14.1 XAUt (~$50.7K) — both pass $25K floor even though token counts < 25_000!
      quoteBalRawByPool: { [xaut.poolAddress.toLowerCase()]: 53_500_000_000_000_000_000n },
      inputBalRawByPool: { [xaut.poolAddress.toLowerCase()]: 14_100_000n },
    });
    const outcome = await fetchCurveOnchainPrices([xaut], null, undefined, undefined, {
      PAXG: { price: 3_600, observedAt: NOW / 1000 - 10, venueKey: "venue:kraken" },
    });
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("xaut-tether")).toBeCloseTo(3_600, 1);
    expect(outcome.value.sellGuardRejections).toEqual([]);
  });

  it("rejects child hop (apyusd-apyx) when parent route (apxusd-apyx) fails sellGuard", async () => {
    const apxusd = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "apxusd-apyx")!;
    const apyusd = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "apyusd-apyx")!;
    mockHealthyMulticall([apxusd, apyusd], {
      quoteBalRawByPool: { [apxusd.poolAddress.toLowerCase()]: 5_000n * 10n ** 6n },
    });
    const outcome = await fetchCurveOnchainPrices([apxusd, apyusd], PAR_MARK);
    expect(outcome.value.prices.has("apxusd-apyx")).toBe(false);
    expect(outcome.value.prices.has("apyusd-apyx")).toBe(false);
    expect(outcome.value.sellGuardRejections).toContainEqual(
      expect.objectContaining({ stablecoinId: "apxusd-apyx", reason: "insufficient-sell-depth" }),
    );
  });

  it("publishes [metapoolKey, basePoolKey] for useUnderlying metapools and skips LP-index balances()", async () => {
    const usd1 = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === "usd1-world-liberty-financial")!;
    const callsSeen: EvmMulticall3Call[] = [];
    mockMulticall3.mockImplementation(async (_chain, calls) => {
      callsSeen.push(...calls);
      return calls.map((c) => ({ label: c.label, success: true, returnData: hexWord("1001003134504998648") }));
    });
    const outcome = await fetchCurveOnchainPrices([usd1], PAR_MARK);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("usd1-world-liberty-financial")).toBeCloseTo(1 / 1.0010031345049986, 10);
    expect(outcome.value.pricePoolKeysByCoinId.get("usd1-world-liberty-financial")).toEqual([
      "ethereum:0xc09e82f81cb811db0922dd48206fc2e212322caf",
      "ethereum:0x4f493b7de8aac7d55f71853688b1f7c8f0243c85",
    ]);
    // Only get_dy_underlying, never balances() on metapools
    expect(callsSeen).toHaveLength(1);
    expect(callsSeen[0]!.callData.startsWith("0x07211ef7")).toBe(true);
  });

  it("uses buy/sell midpoint on Twocrypto (uint256) pools and buy price on StableSwap (int128)", async () => {
    const twoCrypto = makeCurveConfig({
      stablecoinId: "zchf-frankencoin", poolAddress: addr(77), indexAbi: "uint256", inputDecimals: 18, outputDecimals: 18,
    });
    const stableSwap = makeCurveConfig({
      stablecoinId: "usd0-usual", poolAddress: addr(78), inputDecimals: 6, outputDecimals: 18,
    });
    mockHealthyMulticall([twoCrypto, stableSwap], {
      priceByPool: {
        [twoCrypto.poolAddress.toLowerCase()]: { buyPrice: 1.164, sellSmallPrice: 1.156, sellImpactPrice: 1.154 },
        [stableSwap.poolAddress.toLowerCase()]: { buyPrice: 1.002, sellSmallPrice: 0.998, sellImpactPrice: 0.997 },
      },
    });
    const outcome = await fetchCurveOnchainPrices([twoCrypto, stableSwap], PAR_MARK);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("zchf-frankencoin")).toBeCloseTo(1.16, 4);
    expect(outcome.value.prices.get("usd0-usual")).toBeCloseTo(1.002, 4);
  });

  it("combines passing routes via exit-depth weighted median and oldest clock", async () => {
    const routes = [1, 2, 3].map((n) => makeCurveConfig({ stablecoinId: "multi", poolAddress: addr(n) }));
    mockHealthyMulticall(routes, {
      priceByPool: {
        [addr(1)]: { buyPrice: 1.0 },
        [addr(2)]: { buyPrice: 1.002 },
        [addr(3)]: { buyPrice: 1.25 },
      },
      quoteBalRawByPool: {
        [addr(1)]: 70_000_000_000n,
        [addr(2)]: 65_000_000_000n,
        [addr(3)]: 40_000_000_000n,
      },
    });
    const outcome = await fetchCurveOnchainPrices(routes, PAR_MARK);
    expect(outcome.value.prices.get("multi")).toBeCloseTo(1.002, 3);
  });

  it.each([null, { price: 0.87, observedAt: NOW / 1000 - 301 }])("withholds Curve prices without a fresh USDC/USD mark", async (mark) => {
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], mark);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(mockMulticall3).not.toHaveBeenCalled();
  });

  it("discards a chain when closing block hash verification detects a reorg", async () => {
    mockBlockHeader
      .mockResolvedValueOnce({ number: FRESH_BLOCK_NUMBER, timestamp: FRESH_BLOCK_TIMESTAMP, hash: FRESH_BLOCK_HASH })
      .mockResolvedValueOnce({ number: FRESH_BLOCK_NUMBER, timestamp: FRESH_BLOCK_TIMESTAMP, hash: `0x${"cd".repeat(32)}` });
    mockHealthyMulticall([makeCurveConfig()]);
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(outcome.value.unavailableChains?.ethereum).toContain("reorg");
  });

  it("returns upstream-error when Multicall3 returns null (not no-data) and no-data on clean contract reverts", async () => {
    mockMulticall3.mockResolvedValueOnce(null);
    const rpcNull = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
    expect(rpcNull.kind).toBe("upstream-error");

    mockMulticall3.mockImplementationOnce(async (_chain, calls) =>
      calls.map((c) => ({ label: c.label, success: false, returnData: "0x" as const })),
    );
    const reverted = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
    expect(reverted.kind).toBe("no-data");
  });

  it("rejects truncated ABI words (<32 bytes) and truncates oversized Vyper return tails", async () => {
    const meta = makeCurveConfig({
      stablecoinId: "lusd-liquity", poolAddress: "0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA",
      inputIndex: 2, outputIndex: 0, outputDecimals: 18, useUnderlying: true, basePoolAddress: THREE_POOL_ADDRESS,
    });
    mockMulticall3.mockResolvedValueOnce([{ label: "0:buy:lusd-liquity", success: true, returnData: "0x1234" }]);
    expect((await fetchCurveOnchainPrices([meta], PAR_MARK)).kind).toBe("no-data");

    const vyperHex = (`0x${hexWord("984321781412057132").slice(2)}00000002${"0".repeat(120)}`) as `0x${string}`;
    mockMulticall3.mockResolvedValueOnce([{ label: "0:buy:lusd-liquity", success: true, returnData: vyperHex }]);
    const ok = await fetchCurveOnchainPrices([meta], PAR_MARK);
    expect(ok.value.prices.get("lusd-liquity")).toBeCloseTo(1.016, 2);
  });

  it("bounds chain concurrency to <=2 across 4 chains and settles in-flight reads before rethrowing abort", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockBlockNumber.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return FRESH_BLOCK_NUMBER;
    });
    const routes = ["ethereum", "celo", "gnosis", "polygon"].map((chain, i) =>
      makeCurveConfig({ stablecoinId: `coin-${i}`, chain, poolAddress: addr(i + 1) }),
    );
    mockHealthyMulticall(routes);
    const res = await fetchCurveOnchainPrices(routes, PAR_MARK);
    expect(res.kind).toBe("ok");
    expect(maxInFlight).toBeLessThanOrEqual(2);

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

  const hopToken = (id: string, n: number, extra: Partial<CurvePoolConfig> = {}) => makeCurveConfig({
    stablecoinId: id, poolAddress: addr(n), inputIndex: 0, outputIndex: 1, inputDecimals: 18, outputDecimals: 18, ...extra,
  });

  it("enforces maxHopDepth, rejects hop cycles, and skips only unavailable chains", async () => {
    const routes = [
      hopToken("token-a", 1, { hop: { viaStablecoinId: "token-b" }, routeType: "chained-hop", maxHopDepth: 2 }),
      hopToken("token-b", 2, { hop: { viaStablecoinId: "token-c" } }),
      hopToken("token-c", 3),
    ];
    mockHealthyMulticall(routes, {
      priceByPool: { [addr(1)]: { buyPrice: 1.003 }, [addr(2)]: { buyPrice: 1.002 }, [addr(3)]: { buyPrice: 1.001 } },
    });
    const ok = await fetchCurveOnchainPrices(routes, PAR_MARK);
    expect(ok.value.prices.get("token-a")).toBeCloseTo(1.003 * 1.002 * 1.001, 4);
    expect(ok.value.hopDepthByCoinId.get("token-a")).toBe(2);

    const cyclic = [
      hopToken("a", 10, { hop: { viaStablecoinId: "b" }, routeType: "chained-hop", maxHopDepth: 2 }),
      hopToken("b", 11, { hop: { viaStablecoinId: "a" }, routeType: "chained-hop", maxHopDepth: 2 }),
    ];
    mockHealthyMulticall(cyclic);
    expect((await fetchCurveOnchainPrices(cyclic, PAR_MARK)).value.prices.size).toBe(0);

    mockBlockNumber.mockImplementation(async (chain) => chain === "base" ? null : FRESH_BLOCK_NUMBER);
    const partialRoutes = [makeCurveConfig(), makeCurveConfig({ stablecoinId: "on-base", chain: "base", poolAddress: addr(50) })];
    mockHealthyMulticall(partialRoutes);
    const partial = await fetchCurveOnchainPrices(partialRoutes, PAR_MARK);
    expect(partial.kind).toBe("ok");
    expect([...partial.value.prices.keys()]).toEqual(["usdt-tether"]);
    expect(Object.keys(partial.value.unavailableChains!)).toEqual(["base"]);
  });

  it.each([[300, "ok", 1], [301, "upstream-error", 0]] as const)(
    "applies the block freshness cutoff at age %s", async (age, kind, size) => {
      mockBlockHeader.mockResolvedValue({ number: FRESH_BLOCK_NUMBER, timestamp: 1_800_000_000 - age, hash: FRESH_BLOCK_HASH });
      mockHealthyMulticall([makeCurveConfig()]);
      const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], PAR_MARK);
      expect(outcome.kind).toBe(kind);
      expect(outcome.value.prices.size).toBe(size);
    },
  );
});

describe("fetchCurveOracleEma", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.mocked(fetchEvmBlockNumber).mockReset();
    vi.mocked(fetchEvmBlockTimestamp).mockReset();
    vi.mocked(fetchEvmUint256AtBlock).mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["returns price + block metadata when all calls succeed", BigInt(1) * U18, NOW / 1000 - 10, 1],
    ["accepts timestamp within 30s future skew", 9_999_000_000_000_000_000n, NOW / 1000 + 30, 9.999],
  ] as const)("%s", async (_title, raw, ts, price) => {
    vi.mocked(fetchEvmBlockNumber).mockResolvedValue(200);
    vi.mocked(fetchEvmBlockTimestamp).mockResolvedValue(ts);
    vi.mocked(fetchEvmUint256AtBlock).mockResolvedValue(raw);
    const result = await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map());
    expect(result).toEqual({ price, blockNumber: 200, blockTimestamp: ts });
  });

  it("rejects out-of-band EMA values, >30s future skew, and missing RPC values", async () => {
    vi.mocked(fetchEvmBlockNumber).mockResolvedValue(200);
    const nowSec = NOW / 1000;
    for (const [raw, timestamp] of [
      [10n * U18, nowSec],
      [0n, nowSec],
      [null, nowSec],
      [U18, null],
      [U18, nowSec + 31],
    ] as const) {
      vi.mocked(fetchEvmUint256AtBlock).mockResolvedValue(raw);
      vi.mocked(fetchEvmBlockTimestamp).mockResolvedValue(timestamp);
      expect(await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map())).toBeNull();
    }
  });
});
