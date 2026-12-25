import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, parseAbiParameters, keccak256 } from "viem/utils";
import type { PeggedAsset } from "../pegged-asset";
import type { LivePriceContext } from "../authoritative-price-sources/helpers";
import { isPublicImpactCircuitKey } from "@shared/lib/public-health";
import { fetchUsduUniswapV3Price, usduUniswapV3Provider } from "../authoritative-price-sources/usdu-uniswap-v3";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { fetchUsdafUniswapV4Price, usdafUniswapV4Provider } from "../authoritative-price-sources/usdaf-uniswap-v4";
import { fetchUsdsUniswapV4Price, USDS_UNISWAP_V4_POOL_KEY, USDS_UNISWAP_V4_UPSTREAM_KEYS } from "../usds-uniswap-v4";
import { fetchPinnedEthereumRuntime } from "../authoritative-price-sources/pinned-ethereum-runtime";

const reviewedRuntime = readGzipJsonFixture<{ code: string }[]>(
  new URL("./fixtures/usdu-uniswap-v3-runtime.json.gz", import.meta.url),
);
const usdafReviewedRuntime = readGzipJsonFixture<{ code: string }[]>(
  new URL("./fixtures/usdaf-uniswap-v4-runtime.json.gz", import.meta.url),
);

const { blockNumber, blockHeader, rpcBatch } = vi.hoisted(() => ({
  blockNumber: vi.fn(),
  blockHeader: vi.fn(),
  rpcBatch: vi.fn(),
}));

vi.mock("../evm-rpc", () => ({
  fetchEvmBlockNumber: blockNumber,
  fetchEvmBlockHeader: blockHeader,
  fetchEvmRpcBatch: rpcBatch,
}));

const enc = (t: string, v: readonly unknown[]) => encodeAbiParameters(parseAbiParameters(t), v);
const TVL_ABI = "uint256,uint256,uint256,uint256,uint256,uint256,uint160,int24,uint128,uint256,address,uint16,bool,uint8";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const v4Fixture = (
  tvl: readonly [bigint, bigint, bigint, number, bigint, bigint, boolean],
  quotes: readonly (readonly [bigint, bigint])[],
  u256s: readonly bigint[],
) => {
  const rows = [
    enc(TVL_ABI, [tvl[0], tvl[1], 0n, 0n, 0n, 0n, tvl[2], tvl[3], tvl[4], tvl[5], ZERO_ADDR, 0, tvl[6], 0]),
    ...quotes.map((q) => enc("uint256,uint256", q)),
    ...u256s.map((v) => enc("uint256", [v])),
  ];
  rpcBatch.mockImplementation(async (_c, calls) => calls[0].method === "eth_getCode" ? usdafReviewedRuntime.map((r) => r.code) : rows);
};

describe("Universal USD exact Uniswap v3 recovery", () => {
  const NOW = 1_790_981_071, USDU = "0xe4ca6596d2c28014c6f89964f57838e0be9f369b", USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const POOL = "0x30bc4854086128ebb69ee6e67e2a51a87a0b41b0", FACTORY = "0x1f98431c8ad98523631ae4a59f267346ea31f984";
  const IMPLEMENTATION = "0x7df0b1f63e0a467b6aa95b4ed6d299dab9f73750";
  const SQRT = 79202244840415053109981579744n, SMALL_SQRT = 79205237831673328560433859375n, DEPTH_SQRT = 79259423742864703010706301454n;
  const SLOT0 = "uint160,int24,uint16,uint16,uint16,uint8,bool", Q3 = "uint256,uint160,uint32,uint256";
  const context = (overrides: Partial<PeggedAsset> = {}): LivePriceContext => ({
    assetsById: new Map([["usdt-tether", { id: "usdt-tether", price: 0.999782, priceSource: "coingecko", priceConfidence: "single-source",
      priceObservedAt: NOW - 20, priceObservedAtMode: "upstream", ...overrides } as PeggedAsset]]),
  });
  function fixture(overrides: Record<number, `0x${string}`> = {}) {
    const rows = [
      enc("address", [USDT]), enc("address", [USDU]), enc("address", [FACTORY]), enc("uint256", [100n]),
      enc("address", [POOL]), enc("address", [FACTORY]),
      enc(SLOT0, [SQRT, -7, 0, 1, 1, 68, true]), enc("uint256", [26468583721711n]),
      enc("uint256", [6n]), enc("uint256", [6n]),
      ...Array(5).fill(enc("bool", [false])),
      enc("address", ["0x91462fc34e6b1fda7675e3729eeb1e762f5ac80d"]),
      enc("uint256", [313574426051n]), enc("uint256", [448864134050n]),
      enc(Q3, [1000516701n, SMALL_SQRT, 0, 103297n]), enc(Q3, [99956810760n, DEPTH_SQRT, 1, 141976n]),
      enc("address", [IMPLEMENTATION]),
    ];
    for (const [index, value] of Object.entries(overrides)) rows[Number(index)] = value;
    rpcBatch.mockImplementation(async (_chain, calls) => calls[0].method === "eth_getCode" ? reviewedRuntime.map((r) => r.code) : rows);
  }
  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000);
    blockNumber.mockResolvedValue(26107704); blockHeader.mockResolvedValue({ hash: "0xabc", timestamp: NOW - 5 }); fixture();
  });
  afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

  it("normalizes the bounded executable sell quote with fresh tracked USDT and conservative provenance", async () => {
    const result = await fetchUsduUniswapV3Price(context());
    expect(result).toMatchObject({ source: "uniswap-v3-exact", confidence: "fallback", observedAt: NOW - 20, observedAtMode: "upstream" });
    expect(result?.price).toBeCloseTo(1.000298588359182, 12);
    expect(isPublicImpactCircuitKey(usduUniswapV3Provider.liveCircuitSource!)).toBe(false);
    expect(await fetchUsduUniswapV3Price(context({ priceSource: "binance", priceObservedAtMode: "local_fetch" })))
      .toMatchObject({ observedAt: NOW - 20, observedAtMode: "local_fetch" });
  });
  it("limits recovery to Universal USD rather than other USDU deployments", () => {
    expect(["usdu-universal", "usdu-unitas", "usdu-usdu-finance"].map((id) => usduUniswapV3Provider.matches(id))).toEqual([true, false, false]);
  });
  it.each([
    [{ 0: enc("address", [USDU]) }, "identity"], [{ 3: enc("uint256", [500n]) }, "identity"],
    [{ 4: enc("address", [USDU]) }, "identity"], [{ 8: enc("uint256", [18n]) }, "identity"], [{ 20: enc("address", [USDU]) }, "identity"],
    [{ 6: enc(SLOT0, [SQRT, -7, 0, 1, 1, 68, false]) }, "pool-state"], [{ 7: enc("uint256", [0n]) }, "pool-state"],
    ...[10, 11, 12, 13, 14].map((i) => [{ [i]: enc("bool", [true]) }, "execution-disabled"] as const),
    [{ 15: enc("address", [ZERO_ADDR]) }, "execution-disabled"],
    [{ 16: enc("uint256", [9999n * 10n ** 6n]) }, "inventory"],
    [{ 17: enc("uint256", [99956810760n]) }, "quote-depth"],
    [{ 19: enc(Q3, [90000000000n, DEPTH_SQRT, 1, 140000n]) }, "quote-depth"],
    [{ 19: enc(Q3, [106000000000n, DEPTH_SQRT, 1, 140000n]) }, "quote-depth"],
    [{ 18: enc(Q3, [1000516701n, SQRT, 0, 100000n]) }, "quote-depth"],
    [{ 16: enc("uint256", [10000n * 10n ** 6n]), 17: enc("uint256", [30000n * 10n ** 6n]),
      18: enc(Q3, [200000000n, SMALL_SQRT, 0, 100000n]), 19: enc(Q3, [20000000000n, DEPTH_SQRT, 1, 140000n]) }, "tvl-floor"],
    [{ 6: enc("uint256", [1n]) }, "state-malformed"],
  ] as const)("fails closed for %s", async (overrides, reason) => {
    fixture(overrides); const ctx = context();
    expect(await fetchUsduUniswapV3Price(ctx)).toBeNull();
    expect(ctx.lastRejectionReason).toBe(`uniswap-v3-exact:${reason}`);
  });
  it("rejects changed reviewed runtime and missing batch results", async () => {
    rpcBatch.mockResolvedValue(["0x1234", ...reviewedRuntime.slice(1).map((r) => r.code)]);
    const ctx = context(); expect(await fetchUsduUniswapV3Price(ctx)).toBeNull();
    expect(ctx.lastRejectionReason).toBe("uniswap-v3-exact:runtime-code");
    rpcBatch.mockResolvedValueOnce(reviewedRuntime.map((r) => r.code)).mockResolvedValueOnce(null);
    expect(await fetchUsduUniswapV3Price(ctx)).toBeNull(); expect(ctx.lastRejectionReason).toBe("uniswap-v3-exact:state-unavailable");
  });
  it.each([NOW - 300, NOW + 1])("rejects an invalid parent observation clock %s before RPC", async (observedAt) => {
    const ctx = context(); ctx.assetsById.get("usdt-tether")!.priceObservedAt = observedAt;
    expect(await fetchUsduUniswapV3Price(ctx)).toBeNull(); expect(rpcBatch).not.toHaveBeenCalled();
  });
  it("does not substitute nominal par when the tracked parent is missing", async () => {
    const ctx = context(); ctx.assetsById.clear(); expect(await fetchUsduUniswapV3Price(ctx)).toBeNull();
    expect(ctx.lastRejectionReason).toBe("uniswap-v3-exact:parent-unavailable"); expect(blockNumber).not.toHaveBeenCalled();
  });
  it.each([NOW - 300, NOW + 1])("rejects an invalid block clock %s", async (timestamp) => {
    blockHeader.mockResolvedValue({ hash: "0xabc", timestamp }); const ctx = context();
    expect(await fetchUsduUniswapV3Price(ctx)).toBeNull(); expect(ctx.lastRejectionReason).toBe("uniswap-v3-exact:block-age");
  });
  it("rejects a reorganized pinned block", async () => {
    blockHeader.mockResolvedValueOnce({ hash: "0xa", timestamp: NOW - 5 }).mockResolvedValueOnce({ hash: "0xb", timestamp: NOW - 5 });
    const ctx = context(); expect(await fetchUsduUniswapV3Price(ctx)).toBeNull(); expect(ctx.lastRejectionReason).toBe("uniswap-v3-exact:canonical-check");
  });
  it("expires a dependency that becomes stale during execution", async () => {
    blockHeader.mockResolvedValueOnce({ hash: "0xa", timestamp: NOW - 5 }).mockImplementationOnce(async () => {
      vi.setSystemTime((NOW + 280) * 1000); return { hash: "0xa", timestamp: NOW - 5 };
    });
    const ctx = context(); expect(await fetchUsduUniswapV3Price(ctx)).toBeNull(); expect(ctx.lastRejectionReason).toBe("uniswap-v3-exact:dependency-age");
  });
  it("propagates cancellation instead of returning a price", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(fetchUsduUniswapV3Price(context(), controller.signal)).rejects.toThrow();
  });
  it("never replaces a publishable incumbent", async () => {
    const asset = { id: "usdu-universal", price: 1.001, priceSource: "coingecko", priceObservedAt: NOW, priceObservedAtMode: "upstream" } as PeggedAsset;
    expect(await usduUniswapV3Provider.fetchLivePrice?.(asset, context())).toBeNull(); expect(rpcBatch).not.toHaveBeenCalled();
  });
});

describe("USDaf exact Uniswap v4 recovery", () => {
  const NOW = 1_790_117_350;
  const context = (): LivePriceContext => ({
    assetsById: new Map([["usdt-tether", { id: "usdt-tether", price: 0.999914, priceSource: "coingecko", priceConfidence: "single-source",
      priceObservedAt: NOW - 20, priceObservedAtMode: "upstream" } as PeggedAsset]]),
  });
  const fixture = (o: { reserve0?: bigint; depth?: bigint; snapshotBlock?: bigint; paused?: bigint; decimals?: bigint } = {}) => v4Fixture(
    [o.reserve0 ?? 59690168536518584288795n, 28940292033n, 78796397255653201970872n, -276434, 2973670129869840919n, o.snapshotBlock ?? 1n, false],
    [[988511n, 43041n], [o.depth ?? 988181911n, 43073n]], [o.decimals ?? 18n, 6n, o.paused ?? 0n, 0n],
  );
  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000);
    blockNumber.mockResolvedValue(1); blockHeader.mockResolvedValue({ hash: "0xabc", timestamp: NOW - 5 }); fixture();
  });
  afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

  it("recovers the registered USDaf deployment with trusted USDT normalization and conservative provenance", async () => {
    expect([usdafUniswapV4Provider.matches("usdaf-asymmetry"), usdafUniswapV4Provider.matches("usdt-tether")]).toEqual([true, false]);
    expect(TRACKED_META_BY_ID.get("usdaf-asymmetry")?.contracts).toContainEqual(expect.objectContaining({
      chain: "ethereum", address: "0x9cf12ccd6020b6888e4d4c4e4c7aca33c1eb91f8", decimals: 18,
    }));
    expect(await fetchUsdafUniswapV4Price(context())).toMatchObject({ price: 0.988425988054, source: "uniswap-v4-exact",
      confidence: "fallback", observedAt: NOW - 20, observedAtMode: "upstream" });
    expect(isPublicImpactCircuitKey(usdafUniswapV4Provider.liveCircuitSource!)).toBe(false);
  });
  it.each([
    [{ reserve0: 10_000n * 10n ** 18n }, "tvl-floor"], [{ depth: 900_000_000n }, "quote-depth"],
    [{ snapshotBlock: 2n }, "pool-state"], [{ paused: 1n }, "execution-disabled"], [{ decimals: 6n }, "decimals"],
  ] as const)("rejects %s without relaxing the guard", async (options, reason) => {
    fixture(options); const ctx = context();
    expect(await fetchUsdafUniswapV4Price(ctx)).toBeNull();
    expect(ctx.lastRejectionReason).toBe(`uniswap-v4-exact:${reason}`);
  });
  it("rejects changed runtime, malformed/incomplete state, stale clocks, reorg, and incumbent", async () => {
    const ctx = context();
    rpcBatch.mockResolvedValue(["0x1234", ...usdafReviewedRuntime.slice(1).map((r) => r.code)]);
    expect([await fetchUsdafUniswapV4Price(ctx), ctx.lastRejectionReason]).toEqual([null, "uniswap-v4-exact:runtime-code"]);
    rpcBatch.mockResolvedValueOnce(usdafReviewedRuntime.map((r) => r.code)).mockResolvedValueOnce(["0x"]);
    expect([await fetchUsdafUniswapV4Price(ctx), ctx.lastRejectionReason]).toEqual([null, "uniswap-v4-exact:state-unavailable"]);
    rpcBatch.mockResolvedValueOnce(usdafReviewedRuntime.map((r) => r.code)).mockResolvedValueOnce(Array(7).fill(enc("uint256", [1n])));
    expect([await fetchUsdafUniswapV4Price(ctx), ctx.lastRejectionReason]).toEqual([null, "uniswap-v4-exact:state-malformed"]);
    fixture(); ctx.assetsById.get("usdt-tether")!.priceObservedAt = NOW - 300;
    expect(await fetchUsdafUniswapV4Price(ctx)).toBeNull();
    blockHeader.mockResolvedValue({ hash: "0xabc", timestamp: NOW - 300 });
    expect(await fetchUsdafUniswapV4Price(context())).toBeNull();
    blockHeader.mockResolvedValueOnce({ hash: "0xa", timestamp: NOW - 5 }).mockResolvedValueOnce({ hash: "0xb", timestamp: NOW - 5 });
    expect(await fetchUsdafUniswapV4Price(context())).toBeNull();
    const asset = { id: "usdaf-asymmetry", price: 0.99, priceSource: "coingecko", priceObservedAt: NOW, priceObservedAtMode: "upstream" } as PeggedAsset;
    expect(await usdafUniswapV4Provider.fetchLivePrice?.(asset, context())).toBeNull();
  });
});

describe("USDS primary UniV4", () => {
  const NOW = 1_798_225_680, mark = { price: 0.9993, observedAt: NOW - 10 };
  const fx = (o: { r0?: bigint; imp?: bigint; p?: bigint; c?: boolean; s?: bigint } = {}) => v4Fixture(
    [o.r0 ?? 17_574_200_000_000n, 32_433_087n * 10n ** 18n, 79_212_432_687_086_885_429_136_023_637_042_597n, 276318,
      66_623_789_772_228_902_534_879n, o.s ?? 26_709_355n, o.c ?? false],
    [[1_000_524n, 43_000n], [o.imp ?? 100_052_278_416n, 43_000n], [999_464_000_000_000_000n, 43_000n]],
    [6n, 18n, o.p ?? 0n, 0n],
  );
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW * 1000); blockNumber.mockResolvedValue(26_709_355); blockHeader.mockResolvedValue({ hash: "0xabc", timestamp: NOW - 5 }); fx(); });
  afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });
  it("prices USDS via Bitstamp USDT/USD, threads overall deadlineMs, and fails closed on guards", async () => {
    const ok = await fetchUsdsUniswapV4Price(mark);
    expect(ok).toMatchObject({ kind: "ok", value: { quote: { observedAt: NOW - 10, poolKey: USDS_UNISWAP_V4_POOL_KEY, upstreamKeys: USDS_UNISWAP_V4_UPSTREAM_KEYS } } });
    expect(ok.value.quote!.price).toBeCloseTo(((1.000524 + 1 / 0.999464) / 2) * 0.9993, 6);
    expect(blockNumber.mock.calls[0]?.[1]?.deadlineMs).toBe(NOW * 1000 + 12_000);
    for (const [o, reason] of [
      [{ r0: 500_000_000_000n }, "insufficient-depth"], [{ imp: 98_000_000_000n }, "quote-impact"],
      [{ p: 1n }, "execution-disabled"], [{ c: true }, "pool-state"], [{ s: 1n }, "pool-state"],
    ] as const) { fx(o); expect(await fetchUsdsUniswapV4Price(mark)).toEqual({ kind: "no-data", value: { quote: null, rejectionReason: reason } }); }
    expect((await fetchUsdsUniswapV4Price(null)).kind).toBe("upstream-error");
    expect((await fetchUsdsUniswapV4Price({ price: 1, observedAt: NOW - 301 })).kind).toBe("upstream-error");
    blockHeader.mockResolvedValueOnce({ hash: "0xa", timestamp: NOW - 5 }).mockResolvedValueOnce({ hash: "0xb", timestamp: NOW - 5 });
    expect((await fetchUsdsUniswapV4Price(mark)).kind).toBe("upstream-error");
    blockNumber.mockImplementationOnce(async () => { vi.setSystemTime(NOW * 1000 + 12_000); return 26_709_355; });
    expect(await fetchUsdsUniswapV4Price(mark)).toMatchObject({ kind: "upstream-error", reason: "deadline-exceeded" });
  });
});

describe("pinned Ethereum runtime contract", () => {
  const NOW = 1_790_981_071;
  const CODE = "0x6000";
  const REVIEWED_RUNTIME = [["0x0000000000000000000000000000000000000001", keccak256(CODE)]] as const;
  const context: LivePriceContext = { assetsById: new Map() };
  const reject = vi.fn((_reason: string): null => null);

  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000);
    blockNumber.mockResolvedValue(42);
    blockHeader.mockResolvedValue({ number: 42, hash: "0xabc", timestamp: NOW - 299 });
    rpcBatch.mockResolvedValue([CODE]);
  });
  afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

  it("admits reviewed runtime at the last fresh second and pins its block identity", async () => {
    const pinned = await fetchPinnedEthereumRuntime(context, REVIEWED_RUNTIME, reject);
    expect(pinned).toMatchObject({ block: 42, tag: "0x2a", head: { hash: "0xabc", timestamp: NOW - 299 } });
    expect(reject).not.toHaveBeenCalled();
  });
  it.each([NOW - 300, NOW + 1])("rejects an invalid block timestamp %s before reading runtime", async (timestamp) => {
    blockHeader.mockResolvedValue({ number: 42, hash: "0xabc", timestamp });
    expect(await fetchPinnedEthereumRuntime(context, REVIEWED_RUNTIME, reject)).toBeNull();
    expect(reject).toHaveBeenCalledWith("block-age");
    expect(rpcBatch).not.toHaveBeenCalled();
  });
  it("rejects a missing block number without attempting pinned reads", async () => {
    blockNumber.mockResolvedValue(null);
    expect(await fetchPinnedEthereumRuntime(context, REVIEWED_RUNTIME, reject)).toBeNull();
    expect(reject).toHaveBeenCalledWith("block-unavailable");
    expect(blockHeader).not.toHaveBeenCalled();
  });
  it.each([null, [], ["0x6001"], ["0x1"], ["0xzz"], [1]])("rejects unavailable, changed or malformed runtime %j", async (codes) => {
    rpcBatch.mockResolvedValue(codes);
    expect(await fetchPinnedEthereumRuntime(context, REVIEWED_RUNTIME, reject)).toBeNull();
    expect(reject).toHaveBeenCalledWith("runtime-code");
  });
  it("propagates cancellation rather than accepting reviewed runtime", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(fetchPinnedEthereumRuntime(context, REVIEWED_RUNTIME, reject, controller.signal)).rejects.toThrow();
    expect(reject).not.toHaveBeenCalled();
  });
});
