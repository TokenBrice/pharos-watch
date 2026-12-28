import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { CURVE_POOL_CONFIGS, type CurvePoolConfig } from "@shared/lib/curve-pool-configs";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { fetchBitstampPrices, fetchKrakenPrices } from "../cex-tickers";
import { fetchCurveOnchainPrices, fetchCurveOracleEma, type CurveAnchorMarks, type UsdcUsdMark } from "../curve-onchain";
import { configuredPrimaryUpstreamKeys } from "../dex-liquidity-price-lineage";
import {
  fetchEvmBlockHeader,
  fetchEvmBlockNumber,
  fetchEvmBlockTimestamp,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmUint256AtBlock,
  type EvmMulticall3Call,
  type EvmMulticall3Result, type EvmRpcOptions,
} from "../evm-rpc";

vi.mock("../evm-rpc", () => ({
  fetchEvmBlockHeader: vi.fn(),
  fetchEvmBlockNumber: vi.fn(),
  fetchEvmBlockTimestamp: vi.fn(),
  fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
  fetchEvmUint256AtBlock: vi.fn(),
}));

const realRpc = await vi.importActual<typeof import("../evm-rpc")>("../evm-rpc");
const mockBlockNumber = vi.mocked(fetchEvmBlockNumber);
const mockBlockHeader = vi.mocked(fetchEvmBlockHeader);
const mockBlockTimestamp = vi.mocked(fetchEvmBlockTimestamp);
const mockUint256 = vi.mocked(fetchEvmUint256AtBlock);
const mockMulticall3 = vi.mocked(fetchEvmMulticall3Aggregate3AtBlock);

const FRESH_BLOCK_NUMBER = 19_000_000;
const FRESH_BLOCK_HASH = `0x${"ab".repeat(32)}` as const;
const NOW = 1_800_000_000_000;
const FRESH_BLOCK_TIMESTAMP = 1_799_999_970;
const PAR_MARK = { price: 1, observedAt: NOW / 1000, venueKey: "venue:bitstamp" };
const THREE_POOL_ADDRESS = "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7";
const U18 = 10n ** 18n;
const SUSDE_RATE = 1_265_414_910_420_466_400n;
// asset(), decimals(), convertToAssets(1 share), totalAssets(), totalSupply()
const HEALTHY_WRAPPER: Record<string, bigint> = {
  "0x38d52e0f": 0x4c9edd5852cd905f086c759e8383e09bff1e68b3n, "0x313ce567": 18n, "0x07a2d13a": SUSDE_RATE, "0x01e1d114": U18, "0x18160ddd": U18,
};
const SUSDE_MARKS = new Map([["susde-ethena", { price: 1.265, observedAt: FRESH_BLOCK_TIMESTAMP }]]);
const addr = (n: number) => `0x${String(n).padStart(40, "0")}`;

const hexWord = (value: bigint | number | string): `0x${string}` =>
  `0x${BigInt(value).toString(16).padStart(64, "0")}` as `0x${string}`;

const blockHeader = (overrides: { timestamp?: number; hash?: `0x${string}` } = {}) =>
  ({ number: FRESH_BLOCK_NUMBER, timestamp: FRESH_BLOCK_TIMESTAMP, hash: FRESH_BLOCK_HASH, ...overrides });
const priceAtPar = (routes: CurvePoolConfig[]) => fetchCurveOnchainPrices(routes, PAR_MARK);
const word = ({ label }: EvmMulticall3Call, value: bigint | number): EvmMulticall3Result => ({ label, success: true, returnData: hexWord(value) });

const makeCurveConfig = (overrides: Partial<CurvePoolConfig> = {}): CurvePoolConfig => ({
  stablecoinId: "usdt-tether", poolAddress: THREE_POOL_ADDRESS,
  inputIndex: 1, outputIndex: 2, inputDecimals: 6, outputDecimals: 6,
  chain: "ethereum", terminalQuoteAsset: "USDC", ...overrides,
});

const configOf = (id: string) => CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === id)!;

function decodeCallDx(callData: string): bigint {
  return BigInt(`0x${callData.slice(138, 202)}`);
}

function decodeCallIndices(callData: string): [number, number] {
  return [Number(BigInt(`0x${callData.slice(10, 74)}`)), Number(BigInt(`0x${callData.slice(74, 138)}`))];
}

interface PoolState {
  buyPrice?: number; buyOut?: bigint; sellSmallPrice?: number; sellImpactPrice?: number;
  sellRaw?: readonly [bigint, bigint]; quoteBal?: bigint | `0x${string}`; inputBal?: bigint;
}

function mockHealthyMulticall(
  configs: readonly CurvePoolConfig[],
  states: readonly PoolState[] = [],
  wrapperWords: Record<string, bigint | null> = {},
): void {
  const byPoolAndOut = new Map<string, CurvePoolConfig>();
  const byPool = new Map<string, CurvePoolConfig>();
  const stateByPool = new Map(states.map((state, i) => [configs[i]!.poolAddress.toLowerCase(), state]));
  for (const cfg of configs) {
    byPoolAndOut.set(`${cfg.poolAddress.toLowerCase()}:${cfg.outputIndex}`, cfg);
    byPool.set(cfg.poolAddress.toLowerCase(), cfg);
  }
  mockMulticall3.mockImplementation(async (_chain, calls) =>
    calls.map((call): EvmMulticall3Result => {
      if (call.label.includes(":wrapper:")) {
        const raw = { ...HEALTHY_WRAPPER, ...wrapperWords }[call.callData.slice(0, 10)] as bigint | null;
        return raw === null ? { label: call.label, success: false, returnData: "0x" } : word(call, raw);
      }
      const target = call.target.toLowerCase();
      const selector = call.callData.slice(0, 10);
      if (selector === "0x4903b0d1") {
        const idx = Number(BigInt(`0x${call.callData.slice(10, 74)}`));
        const cfg = configs.find((c) => c.poolAddress.toLowerCase() === target && (c.inputIndex === idx || c.outputIndex === idx))
          ?? byPool.get(target)!;
        const isQuote = idx === cfg.inputIndex;
        const custom = stateByPool.get(target)?.[isQuote ? "quoteBal" : "inputBal"];
        if (typeof custom === "string") return { label: call.label, success: true, returnData: custom };
        const dec = isQuote ? cfg.inputDecimals : cfg.outputDecimals;
        return word(call, custom ?? 1_000_000n * 10n ** BigInt(dec));
      }
      const [i, j] = decodeCallIndices(call.callData);
      const dx = decodeCallDx(call.callData);
      const cfg = byPoolAndOut.get(`${target}:${j}`) ?? byPoolAndOut.get(`${target}:${i}`) ?? byPool.get(target)!;
      const custom = stateByPool.get(target);
      const isBuy = i === cfg.inputIndex && j === cfg.outputIndex;
      if (isBuy) {
        if (custom?.buyOut != null) return word(call, custom.buyOut);
        const price = custom?.buyPrice ?? 1;
        const inputFloat = Number(dx) / 10 ** cfg.inputDecimals;
        const outFloat = inputFloat / price;
        return word(call, Math.round(outFloat * 10 ** cfg.outputDecimals));
      }
      const isImpact = call.label.startsWith("sellImpact:");
      if (custom?.sellRaw) return word(call, custom.sellRaw[isImpact ? 1 : 0]);
      const sellPrice = (isImpact ? custom?.sellImpactPrice : custom?.sellSmallPrice) ?? custom?.buyPrice ?? 1;
      const sellTokens = Number(dx) / 10 ** cfg.outputDecimals;
      const outQuote = sellTokens * sellPrice;
      return word(call, Math.round(outQuote * 10 ** cfg.inputDecimals));
    }),
  );
}

describe("fetchCurveOnchainPrices", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mockBlockNumber.mockResolvedValue(FRESH_BLOCK_NUMBER);
    mockBlockHeader.mockResolvedValue(blockHeader());
    mockBlockTimestamp.mockResolvedValue(FRESH_BLOCK_TIMESTAMP);
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("batches all 50 CURVE_POOL_CONFIGS via Multicall3 with multi-anchor support and closing-block verification", async () => {
    const anchors: CurveAnchorMarks = {
      USDC: PAR_MARK,
      EURC: { price: 1.07, observedAt: NOW / 1000 - 15, venueKeys: ["venue:coinbase", "venue:kraken"] },
      PAXG: { price: 3_600, observedAt: NOW / 1000 - 20, venueKey: "venue:kraken" },
    };
    mockHealthyMulticall(CURVE_POOL_CONFIGS);
    const full = await fetchCurveOnchainPrices(CURVE_POOL_CONFIGS, PAR_MARK, undefined, undefined, anchors, SUSDE_MARKS);
    expect(full.kind).toBe("ok");
    expect(full.value.prices.size).toBe(CURVE_POOL_CONFIGS.length);
    expect(full.value.sellGuardRejections).toEqual([]);
    expect(mockMulticall3).toHaveBeenCalled();
    expect(mockMulticall3.mock.calls.every(([, , , opts]) => opts?.multicallBatchSize === 24)).toBe(true);
    expect(full.value.prices.get("europ-schuman")).toBeCloseTo(1.07, 4);
    expect(full.value.anchorVenueKeysByCoinId?.get("europ-schuman")).toEqual(["venue:coinbase", "venue:kraken"]);
    expect(full.value.prices.get("xaut-tether")).toBeCloseTo(3_600, 1);
    expect(full.value.anchorVenueKeysByCoinId?.get("xaut-tether")).toEqual(["venue:kraken"]);
    expect(mockBlockHeader).toHaveBeenCalledTimes(10);
  });

  it("keeps audited Curve route configs uniquely keyed and propagates dynamic anchor & metapool basePool keys", () => {
    const keys = CURVE_POOL_CONFIGS.map((c) => `${c.stablecoinId}:${c.chain}:${c.poolAddress.toLowerCase()}:${c.inputIndex}:${c.outputIndex}`);
    expect(new Set(keys).size).toBe(keys.length);
    const upstream = configuredPrimaryUpstreamKeys("alusd-alchemix", "venue:kraken");
    for (const k of ["ethereum:0x17f9682c9cd1a448b31c0428f1d0783ed13a9fa3", "ethereum:0x13e12bb0e6a2f1a3d6901a59a9d585e89a6243e1", "ethereum:0x4dece678ceceb27446b35c672dc7d61f30bad69e", "venue:kraken"]) expect(upstream.has(k)).toBe(true);
    expect(upstream.has("venue:bitstamp")).toBe(false);
    const usd1Upstream = configuredPrimaryUpstreamKeys("usd1-world-liberty-financial");
    expect([usd1Upstream.has("ethereum:0xc09e82f81cb811db0922dd48206fc2e212322caf"), usd1Upstream.has("ethereum:0x4f493b7de8aac7d55f71853688b1f7c8f0243c85")]).toEqual([true, true]);
    // EURC- and PAXG-quoted routes anchor on Kraken, never the USDC default.
    for (const id of ["europ-schuman", "xaut-tether"]) {
      const crossUpstream = configuredPrimaryUpstreamKeys(id);
      expect([crossUpstream.has("venue:kraken"), crossUpstream.has("venue:bitstamp")]).toEqual([true, false]);
    }
  });

  it.each([
    [30_000, 30_000, 1.0, 1.0, true, null],
    [10_000, 30_000, 1.0, 1.0, false, "insufficient-sell-depth"],
    [30_000, 10_000, 1.0, 1.0, false, "input-balance"],
    [30_000, 30_000, 1.0, 0.90, false, "impact"],
    [null, 30_000, 1.0, 1.0, false, "rpc"],
  ] as const)("enforces mandatory default sellGuard on non-metapool routes (%s/%s/%s/%s -> %s, %s)", async (quoteBal, inputBal, smallP, impP, accepted, reason) => {
    const route = makeCurveConfig({ stablecoinId: "default-guarded", poolAddress: addr(99) });
    mockHealthyMulticall([route], [{
      buyPrice: 1, sellSmallPrice: smallP, sellImpactPrice: impP,
      quoteBal: quoteBal == null ? "0x1234" : BigInt(quoteBal) * 10n ** 6n, inputBal: BigInt(inputBal) * 10n ** 6n,
    }]);
    const outcome = await priceAtPar([route]);
    expect(outcome.value.prices.has("default-guarded")).toBe(accepted);
    expect(outcome.value.sellGuardRejections).toEqual(
      reason ? [expect.objectContaining({ stablecoinId: "default-guarded", reason })] : [],
    );
  });

  it("accepts exactly 5% on fixed Curve sells and rejects one raw unit outside", async () => {
    const saturn = configOf("susdat-saturn");
    for (const route of [saturn, { ...saturn, inputDecimals: 18 }]) {
      const unit = 10n ** BigInt(route.inputDecimals);
      for (const sign of [-1n, 1n]) for (const extra of [0n, sign]) {
        const edge = (100n + sign * 5n) * unit;
        for (const sellRaw of [[edge + extra, edge * 500n], [100n * unit, edge * 500n + extra]] as const) {
          mockHealthyMulticall([route], [{ sellRaw }]);
          const { value } = await priceAtPar([route]);
          expect(value.prices.has(route.stablecoinId), String(sellRaw)).toBe(extra === 0n);
          expect(value.sellGuardRejections!.map(r => r.reason)).toEqual(extra === 0n ? [] : ["impact"]);
        }
      }
    }
  });

  it("scales default sellGuard probes cleanly for gold assets (xaut-tether) without BigInt overflow", async () => {
    const xaut = configOf("xaut-tether");
    mockHealthyMulticall([xaut],
      // 53.5 PAXG (~$192K) and 14.1 XAUt (~$50.7K) — both pass $25K floor even though token counts < 25_000!
      [{ quoteBal: 53_500_000_000_000_000_000n, inputBal: 14_100_000n }]);
    const outcome = await fetchCurveOnchainPrices([xaut], null, undefined, undefined, {
      PAXG: { price: 3_600, observedAt: NOW / 1000 - 10, venueKey: "venue:kraken" },
    });
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("xaut-tether")).toBeCloseTo(3_600, 1);
    expect(outcome.value.sellGuardRejections).toEqual([]);
  });

  it("rejects child hop (apyusd-apyx) when parent route (apxusd-apyx) fails sellGuard", async () => {
    const apxusd = configOf("apxusd-apyx");
    const apyusd = configOf("apyusd-apyx");
    mockHealthyMulticall([apxusd, apyusd], [{ quoteBal: 5_000n * 10n ** 6n }]);
    const outcome = await priceAtPar([apxusd, apyusd]);
    expect(outcome.value.prices.has("apxusd-apyx")).toBe(false);
    expect(outcome.value.prices.has("apyusd-apyx")).toBe(false);
    expect(outcome.value.sellGuardRejections).toContainEqual(
      expect.objectContaining({ stablecoinId: "apxusd-apyx", reason: "insufficient-sell-depth" }),
    );
  });

  it("publishes [metapoolKey, basePoolKey] for useUnderlying metapools and skips LP-index balances()", async () => {
    const usd1 = configOf("usd1-world-liberty-financial"), callsSeen: EvmMulticall3Call[] = [];
    mockMulticall3.mockImplementation(async (_c, calls) => { callsSeen.push(...calls); return calls.map((c) => ({ label: c.label, success: true, returnData: hexWord("1001003134504998648") })); });
    const outcome = await priceAtPar([usd1]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("usd1-world-liberty-financial")).toBeCloseTo(1 / 1.0010031345049986, 10);
    expect(outcome.value.pricePoolKeysByCoinId.get("usd1-world-liberty-financial")).toEqual(["ethereum:0xc09e82f81cb811db0922dd48206fc2e212322caf", "ethereum:0x4f493b7de8aac7d55f71853688b1f7c8f0243c85"]);
    expect([callsSeen.length, callsSeen[0]!.callData.startsWith("0x07211ef7")]).toEqual([1, true]);
  });

  it("uses buy/sell midpoint on Twocrypto (uint256) pools and buy price on StableSwap (int128)", async () => {
    const twoCrypto = makeCurveConfig({ stablecoinId: "zchf-frankencoin", poolAddress: addr(77), indexAbi: "uint256", inputDecimals: 18, outputDecimals: 18 });
    const stableSwap = makeCurveConfig({ stablecoinId: "usd0-usual", poolAddress: addr(78), inputDecimals: 6, outputDecimals: 18 });
    mockHealthyMulticall([twoCrypto, stableSwap], [
      { buyPrice: 1.164, sellSmallPrice: 1.156, sellImpactPrice: 1.154 },
      { buyPrice: 1.002, sellSmallPrice: 0.998, sellImpactPrice: 0.997 },
    ]);
    const outcome = await priceAtPar([twoCrypto, stableSwap]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("zchf-frankencoin")).toBeCloseTo(1.16, 4);
    expect(outcome.value.prices.get("usd0-usual")).toBeCloseTo(1.002, 4);
  });

  it("combines passing routes via exit-depth weighted median and oldest clock", async () => {
    const routes = [1, 2, 3].map((n) => makeCurveConfig({ stablecoinId: "multi", poolAddress: addr(n) }));
    mockHealthyMulticall(routes, [
      { buyPrice: 1.0, quoteBal: 70_000_000_000n }, { buyPrice: 1.002, quoteBal: 65_000_000_000n }, { buyPrice: 1.25, quoteBal: 40_000_000_000n },
    ]);
    expect((await priceAtPar(routes)).value.prices.get("multi")).toBeCloseTo(1.002, 3);
  });

  it.each([null, { price: 0.87, observedAt: NOW / 1000 - 301 }])("withholds Curve prices without a fresh USDC/USD mark", async (mark) => {
    const outcome = await fetchCurveOnchainPrices([makeCurveConfig()], mark);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(mockMulticall3).not.toHaveBeenCalled();
  });

  it("discards a chain when closing block hash verification detects a reorg", async () => {
    mockBlockHeader
      .mockResolvedValueOnce(blockHeader())
      .mockResolvedValueOnce(blockHeader({ hash: `0x${"cd".repeat(32)}` }));
    mockHealthyMulticall([makeCurveConfig()]);
    const outcome = await priceAtPar([makeCurveConfig()]);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(outcome.value.unavailableChains?.ethereum).toContain("reorg");
  });

  it("returns upstream-error when Multicall3 returns null (not no-data) and no-data on clean contract reverts", async () => {
    mockMulticall3.mockResolvedValueOnce(null);
    const rpcNull = await priceAtPar([makeCurveConfig()]);
    expect(rpcNull.kind).toBe("upstream-error");

    mockMulticall3.mockImplementationOnce(async (_chain, calls) =>
      calls.map((c) => ({ label: c.label, success: false, returnData: "0x" as const })),
    );
    const reverted = await priceAtPar([makeCurveConfig()]);
    expect(reverted.kind).toBe("no-data");
  });

  it("rejects truncated ABI words (<32 bytes) and truncates oversized Vyper return tails", async () => {
    const meta = makeCurveConfig({
      stablecoinId: "lusd-liquity", poolAddress: "0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA",
      inputIndex: 2, outputIndex: 0, outputDecimals: 18, useUnderlying: true, basePoolAddress: THREE_POOL_ADDRESS,
    });
    mockMulticall3.mockResolvedValueOnce([{ label: "0:buy:lusd-liquity", success: true, returnData: "0x1234" }]);
    expect((await priceAtPar([meta])).kind).toBe("no-data");

    const vyperHex = (`0x${hexWord("984321781412057132").slice(2)}00000002${"0".repeat(120)}`) as `0x${string}`;
    mockMulticall3.mockResolvedValueOnce([{ label: "0:buy:lusd-liquity", success: true, returnData: vyperHex }]);
    const ok = await priceAtPar([meta]);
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
    const res = await priceAtPar(routes);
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

  // Each read first awaits `gate` with its Arbitrum read index (-1 on Ethereum); a null gate fails the read.
  const readBoth = (gate: (read: number, options: EvmRpcOptions) => unknown, signal?: AbortSignal) => {
    vi.useFakeTimers({ now: NOW });
    const routes = [makeCurveConfig(), makeCurveConfig({ stablecoinId: "on-arbitrum", chain: "arbitrum", poolAddress: addr(61) })];
    mockHealthyMulticall(routes);
    let reads = 0;
    for (const mock of [mockBlockNumber, mockBlockHeader, mockMulticall3] as Mock[]) {
      const healthy = mock.getMockImplementation()!;
      mock.mockImplementation(async (...args) => await gate(args[0] === "arbitrum" ? reads++ : -1, args.at(-1)) === null ? null : healthy(...args));
    }
    return fetchCurveOnchainPrices(routes, PAR_MARK, signal);
  };
  // The real RPC client against endpoints that never answer.
  const hangAt = (hung: number) => (read: number, options: EvmRpcOptions) => {
    vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason))));
    return read === hung ? realRpc.fetchEvmBlockNumber("arbitrum", { ...options, extraRpcUrls: ["https://a.test", "https://b.test"] }) : 0;
  };
  const slow = (ms: number) => () => new Promise((resolve) => setTimeout(resolve, ms));
  it.each([
    ...[0, 1, 2, 3, 4].map((read) => [`read ${read} hangs`, hangAt(read), false] as const),
    ["reads total 11,995ms", slow(2_399), true], ["reads total 12,000ms", slow(2_400), false],
  ] as const)("bounds only Arbitrum to one 12s budget: %s", async (_title, gate, admitted) => {
    const pending = readBoth(gate);
    await vi.runAllTimersAsync();
    expect(Date.now()).toBeLessThanOrEqual(NOW + 12_000);
    const { kind, value } = await pending;
    expect([kind, [...value.prices.keys()]]).toEqual(["ok", ["usdt-tether", ...(admitted ? ["on-arbitrum"] : [])]]);
    expect(value.unavailableChains).toEqual(admitted ? undefined : { arbitrum: expect.stringContaining("12000ms budget") });
  });

  it("rethrows caller cancellation from a hung Arbitrum read", async () => {
    const controller = new AbortController();
    const rejected = expect(readBoth(hangAt(0), controller.signal)).rejects.toThrow("slot cancelled");
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(new Error("slot cancelled"));
    await rejected; // Fake time is frozen here, so only the abort can settle the read.
  });

  const hopToken = (id: string, n: number, extra: Partial<CurvePoolConfig> = {}) => makeCurveConfig({
    stablecoinId: id, poolAddress: addr(n), inputIndex: 0, outputIndex: 1, inputDecimals: 18, outputDecimals: 18, ...extra,
  });

  it("prices DOLA through a verified sUSDe NAV and withholds it when any wrapper guard fails", async () => {
    const [dola, usde] = [configOf("dola-inverse-finance"), configOf("usde-ethena")];
    const read = (marks: Parameters<typeof fetchCurveOnchainPrices>[5] = SUSDE_MARKS, wrapper: Record<string, bigint | null> = {}, route = dola, usdc: Partial<UsdcUsdMark> = {}, buyOut = U18, parents = [usde]) => {
      mockHealthyMulticall([route, ...parents], [{ buyPrice: 0.99 * 1.2654149104204664 }, { buyOut }], wrapper);
      return fetchCurveOnchainPrices([route, ...parents], { ...PAR_MARK, ...usdc }, undefined, undefined, undefined, marks);
    };
    const ok = (await read()).value;
    expect(ok.prices.get(dola.stablecoinId)).toBeCloseTo(0.99 * 1.2654149104204664 ** 2, 10);
    expect([ok.routeTypeByCoinId.get(dola.stablecoinId), ok.hopDepthByCoinId.get(dola.stablecoinId), ok.pricePoolKeysByCoinId.get(dola.stablecoinId)])
      .toEqual(["trusted-wrapper", 1, [dola, usde].map((c) => `ethereum:${c.poolAddress.toLowerCase()}`)]);
    const mark = (price: number, age = 30) => new Map([["susde-ethena", { price, observedAt: NOW / 1000 - age }]]);
    for (const [raw, delta] of [[U18 / 2n, -1n], [5n * U18, 1n]] as const) {
      const atLimit = mark(Number(raw) / 1e18);
      expect((await read(atLimit, { "0x07a2d13a": raw })).value.prices.has(dola.stablecoinId)).toBe(true);
      const outside = await read(atLimit, { "0x07a2d13a": raw + delta });
      expect(outside.value.sellGuardRejections!.map(r => r.reason)).toEqual(["wrapper-nav"]);
    }
    // Literal -1% and +1% marks, each paired with the adjacent double outside the limit.
    for (const [usd, rate, low, belowLow, high, aboveHigh] of [
      [1, 1_263n, 1.25037, 1.2503699999999998, 1.27563, 1.2756300000000003],
      [1, 1_290n, 1.2771, 1.2770999999999997, 1.3029, 1.3029000000000002],
      [0.995, 1_202n, 1.1840301, 1.1840300999999998, 1.2079499, 1.2079499000000002],
    ] as const) for (const price of [low, high, belowLow, aboveHigh]) {
      const { value } = await read(mark(price), { "0x07a2d13a": rate * 10n ** 15n }, dola, { price: usd });
      const admitted = price === low || price === high;
      expect([price, value.prices.has(dola.stablecoinId), value.sellGuardRejections!.map((r) => r.reason)])
        .toEqual([price, admitted, admitted ? [] : ["wrapper-nav-divergence"]]);
    }
    // Exact +1% and -1% marks, then one raw unit of vault assets or USDe output to either side of the limit.
    // Real exchange books must reach the guard as decimals: their float midpoints round to the wrong side.
    const parsedBook = async (venue: "bitstamp" | "kraken", bid: string, ask: string): Promise<Partial<UsdcUsdMark>> => {
      const at = NOW / 1000;
      mockFetch([{ match: () => true, body: venue === "bitstamp"
        ? [{ pair: "USDC/USD", bid, ask, volume: "1", timestamp: String(at) }]
        : { error: [], result: { USDCUSD: { bids: [[bid, "1", at]], asks: [[ask, "1", at]] } } } }]);
      const { value } = await (venue === "bitstamp" ? fetchBitstampPrices() : fetchKrakenPrices(["USDC"]));
      return { price: value.prices.get("USDC")!, bidAsk: value.bidAskBySymbol?.get("USDC") };
    };
    const exactAnchors: [Partial<UsdcUsdMark>, bigint][] = [[{ price: 1 }, U18], [{ price: 0.9999 }, 9_999n * 10n ** 14n]];
    for (const venue of ["bitstamp", "kraken"] as const) exactAnchors.push(
      [await parsedBook(venue, "1.0000", "1.0001"), 1_000_050n * 10n ** 12n],
      [await parsedBook(venue, ".9993", "9.995e-1"), 9_994n * 10n ** 14n],
    );
    for (const [usdc, out] of exactAnchors)
      for (const [price, inward] of [[1.27563, 1n], [1.25037, -1n]] as const)
        for (const [assets, usdeOut] of [[0n, 0n], [1n, 0n], [-1n, 0n], [0n, 1n], [0n, -1n]] as const) {
          const { value } = await read(mark(price), { "0x07a2d13a": 1_263n * 10n ** 15n + inward * assets }, dola, usdc, out - inward * usdeOut);
          const admitted = assets + usdeOut >= 0n;
          expect([usdc, price, assets, usdeOut, value.prices.has(dola.stablecoinId), value.sellGuardRejections!.map((r) => r.reason)])
            .toEqual([usdc, price, assets, usdeOut, admitted, admitted ? [] : ["wrapper-nav-divergence"]]);
          expect(() => JSON.stringify(Object.values(value).map((field) => field instanceof Map ? [...field] : field))).not.toThrow();
        }
    // An unreadable or oversized book leaves the NAV unproven and never falls back to the float price.
    for (const bid of ["", "x", "-1", "0", `1.${"0".repeat(64)}`]) {
      const { value } = await read(SUSDE_MARKS, {}, dola, { bidAsk: [bid, "1"] });
      expect([bid, [...value.prices.keys()], value.sellGuardRejections!.map((r) => r.reason)]).toEqual([bid, ["usde-ethena"], ["wrapper-nav"]]);
    }
    // A midpoint or median parent has no single raw ratio, so the NAV stays unproven.
    for (const parents of [[{ ...usde, indexAbi: "uint256" as const }], [usde, { ...usde, poolAddress: addr(5) }]]) {
      const { value } = await read(SUSDE_MARKS, {}, dola, {}, U18, parents);
      expect([[...value.prices.keys()], value.sellGuardRejections!.map((r) => r.reason)]).toEqual([["usde-ethena"], ["wrapper-nav"]]);
    }
    const invalidVault: Record<string, bigint | null>[] = [
      { "0x38d52e0f": 1n }, { "0x313ce567": 6n }, { "0x07a2d13a": 6n * U18 }, { "0x01e1d114": 0n }, { "0x18160ddd": null },
    ];
    for (const [reason, cases] of [
      ["wrapper-nav", invalidVault],
      ["wrapper-mark-unavailable", [new Map(), mark(1.265, 901), mark(1.265, -1)]], ["wrapper-nav-divergence", [mark(1.24)]],
    ] as const) for (const input of cases) {
      const { value } = await (input instanceof Map ? read(input) : read(SUSDE_MARKS, input));
      expect([[...value.prices.keys()], value.sellGuardRejections]).toEqual([["usde-ethena"], [expect.objectContaining({ stablecoinId: dola.stablecoinId, reason })]]);
    }
    expect((await read(SUSDE_MARKS, {}, { ...dola, routeType: "one-hop" })).value.prices.has(dola.stablecoinId)).toBe(false);
    // The closing header read takes 1s: age is judged after it, future dating against the entry clock.
    for (const [age, reasons] of [[899, []], [900, ["wrapper-mark-unavailable"]], [-1, ["wrapper-mark-unavailable"]]] as const) {
      vi.setSystemTime(NOW);
      mockBlockHeader.mockResolvedValueOnce(blockHeader()).mockImplementationOnce(async () => (vi.setSystemTime(NOW + 1_000), blockHeader()));
      const { value } = await read(mark(1.265, age));
      expect([Date.now(), value.prices.has(dola.stablecoinId), value.sellGuardRejections!.map((r) => r.reason)]).toEqual([NOW + 1_000, !reasons.length, reasons]);
    }
  });

  it("enforces maxHopDepth, rejects hop cycles, and skips only unavailable chains", async () => {
    const routes = [
      hopToken("token-a", 1, { hop: { viaStablecoinId: "token-b" }, routeType: "chained-hop", maxHopDepth: 2 }),
      hopToken("token-b", 2, { hop: { viaStablecoinId: "token-c" } }),
      hopToken("token-c", 3),
    ];
    mockHealthyMulticall(routes, [{ buyPrice: 1.003 }, { buyPrice: 1.002 }, { buyPrice: 1.001 }]);
    const ok = await priceAtPar(routes);
    expect(ok.value.prices.get("token-a")).toBeCloseTo(1.003 * 1.002 * 1.001, 4);
    expect(ok.value.hopDepthByCoinId.get("token-a")).toBe(2);
    const cyclic = [
      hopToken("a", 10, { hop: { viaStablecoinId: "b" }, routeType: "chained-hop", maxHopDepth: 2 }),
      hopToken("b", 11, { hop: { viaStablecoinId: "a" }, routeType: "chained-hop", maxHopDepth: 2 }),
    ];
    mockHealthyMulticall(cyclic);
    expect((await priceAtPar(cyclic)).value.prices.size).toBe(0);
    mockBlockNumber.mockImplementation(async (chain) => chain === "base" ? null : FRESH_BLOCK_NUMBER);
    const partialRoutes = [makeCurveConfig(), makeCurveConfig({ stablecoinId: "on-base", chain: "base", poolAddress: addr(50) })];
    mockHealthyMulticall(partialRoutes);
    const partial = await priceAtPar(partialRoutes);
    expect([partial.kind, [...partial.value.prices.keys()], Object.keys(partial.value.unavailableChains!)]).toEqual(["ok", ["usdt-tether"], ["base"]]);
  });

  it.each([[300, "ok", 1], [301, "upstream-error", 0]] as const)(
    "applies the block freshness cutoff at age %s", async (age, kind, size) => {
      mockBlockHeader.mockResolvedValue(blockHeader({ timestamp: 1_800_000_000 - age }));
      mockHealthyMulticall([makeCurveConfig()]);
      const outcome = await priceAtPar([makeCurveConfig()]);
      expect(outcome.kind).toBe(kind);
      expect(outcome.value.prices.size).toBe(size);
    },
  );
});

describe("fetchCurveOracleEma", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mockBlockNumber.mockReset();
    mockBlockTimestamp.mockReset();
    mockUint256.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["returns price + block metadata when all calls succeed", BigInt(1) * U18, NOW / 1000 - 10, 1],
    ["accepts timestamp within 30s future skew", 9_999_000_000_000_000_000n, NOW / 1000 + 30, 9.999],
  ] as const)("%s", async (_title, raw, ts, price) => {
    mockBlockNumber.mockResolvedValue(200);
    mockBlockTimestamp.mockResolvedValue(ts);
    mockUint256.mockResolvedValue(raw);
    const result = await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map());
    expect(result).toEqual({ price, blockNumber: 200, blockTimestamp: ts });
  });

  it("rejects out-of-band EMA values, >30s future skew, and missing RPC values", async () => {
    mockBlockNumber.mockResolvedValue(200);
    const nowSec = NOW / 1000;
    for (const [raw, timestamp] of [[10n * U18, nowSec], [0n, nowSec], [null, nowSec], [U18, null], [U18, nowSec + 31]] as const) {
      mockUint256.mockResolvedValue(raw);
      mockBlockTimestamp.mockResolvedValue(timestamp);
      expect(await fetchCurveOracleEma("ethereum", "0xaa", "0xbb", new Map())).toBeNull();
    }
  });
});
