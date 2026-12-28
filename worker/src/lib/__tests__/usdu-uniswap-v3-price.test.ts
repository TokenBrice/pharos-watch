import {
  fetchEvmBlockNumberMock as blockNumber, fetchEvmBlockHeaderMock as blockHeader, fetchEvmRpcBatchMock as rpcBatch,
  fetchEvmBlockTimestampMock, createAidRedeemerFixture, createDeuroBridgeFixtures, WAVE2_NUSD_GOOD, WAVE2_USDU_POOL,
  mockWave2Batch, wave2Head, fetchLiveOverrides, unpricedChild, freshParent,
} from "./authoritative-price-sources.test-support";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { encodeAbiParameters, parseAbiParameters, keccak256 } from "viem/utils";
import type { PeggedAsset } from "../pegged-asset";
import type { LivePriceContext } from "../authoritative-price-sources/helpers";
import { isPublicImpactCircuitKey } from "@shared/lib/public-health";
import { fetchUsduUniswapV3Price, usduUniswapV3Provider } from "../authoritative-price-sources/usdu-uniswap-v3";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { fetchUsdafUniswapV4Price, usdafUniswapV4Provider } from "../authoritative-price-sources/usdaf-uniswap-v4";
import { USDS_UNISWAP_V4_POOL_KEY, USDS_UNISWAP_V4_UPSTREAM_KEYS } from "../dex-liquidity-price-lineage";
import { fetchUsdsUniswapV4Price } from "../usds-uniswap-v4-price";
import { fetchCanonicalPinnedEthereumState } from "../authoritative-price-sources/pinned-ethereum-runtime";

const reviewedRuntime = readGzipJsonFixture<{ code: string }[]>(
  new URL("./fixtures/usdu-uniswap-v3-runtime.json.gz", import.meta.url),
);
const usdafReviewedRuntime = readGzipJsonFixture<{ code: string }[]>(
  new URL("./fixtures/usdaf-uniswap-v4-runtime.json.gz", import.meta.url),
);

// The nUSD fixture stores the four reviewed runtime hashes in place of bytecode.
vi.mock("viem/utils", async (original) => {
  const actual = await original<typeof import("viem/utils")>();
  return { ...actual, keccak256: (v: `0x${string}`) => WAVE2_NUSD_GOOD.slice(0, 4).includes(v) ? v : actual.keccak256(v) };
});

const USDU = "0xe4ca6596d2c28014c6f89964f57838e0be9f369b", USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const POOL = "0x30bc4854086128ebb69ee6e67e2a51a87a0b41b0", FACTORY = "0x1f98431c8ad98523631ae4a59f267346ea31f984";
const IMPLEMENTATION = "0x7df0b1f63e0a467b6aa95b4ed6d299dab9f73750";
const SQRT = 79202244840415053109981579744n;
const SMALL_SQRT = 79205237831673328560433859375n;
const DEPTH_SQRT = 79259423742864703010706301454n;
const encode = (types: string, values: readonly unknown[]) => encodeAbiParameters(parseAbiParameters(types), values);
const quoteResult = (values: readonly unknown[]) => encode("uint256,uint160,uint32,uint256", values);
function usduFixture(overrides: Record<number, `0x${string}`> = {}) {
  const rows = [
    encode("address", [USDT]), encode("address", [USDU]), encode("address", [FACTORY]), encode("uint256", [100n]),
    encode("address", [POOL]), encode("address", [FACTORY]),
    encode("uint160,int24,uint16,uint16,uint16,uint8,bool", [SQRT, -7, 0, 1, 1, 68, true]), encode("uint256", [26468583721711n]),
    encode("uint256", [6n]), encode("uint256", [6n]),
    encode("bool", [false]), encode("bool", [false]), encode("bool", [false]), encode("bool", [false]), encode("bool", [false]),
    encode("address", ["0x91462fc34e6b1fda7675e3729eeb1e762f5ac80d"]),
    encode("uint256", [313574426051n]), encode("uint256", [448864134050n]),
    quoteResult([1000516701n, SMALL_SQRT, 0, 103297n]),
    quoteResult([99956810760n, DEPTH_SQRT, 1, 141976n]),
    encode("address", [IMPLEMENTATION]),
  ];
  for (const [index, value] of Object.entries(overrides)) rows[Number(index)] = value;
  rpcBatch.mockImplementation(async (_chain, calls) => calls[0].method === "eth_getCode" ? reviewedRuntime.map((r) => r.code) : rows);
}
type V4Pool = [reserve0: bigint, reserve1: bigint, sqrtPrice: bigint, tick: number, liquidity: bigint, snapshotBlock: bigint, customAccounting?: boolean];
function v4Fixture([reserve0, reserve1, sqrtPrice, tick, liquidity, snapshotBlock, custom = false]: V4Pool, quotes: bigint[], words: bigint[]) {
  const rows = [
    encode("uint256,uint256,uint256,uint256,uint256,uint256,uint160,int24,uint128,uint256,address,uint16,bool,uint8", [
      reserve0, reserve1, 0n, 0n, 0n, 0n, sqrtPrice, tick, liquidity, snapshotBlock, "0x0000000000000000000000000000000000000000", 0, custom, 0,
    ]),
    ...quotes.map((quote) => encode("uint256,uint256", [quote, 43_000n])), ...words.map((word) => encode("uint256", [word])),
  ];
  rpcBatch.mockImplementation(async (_chain, calls) => calls[0].method === "eth_getCode" ? usdafReviewedRuntime.map((r) => r.code) : rows);
}
const usdafFixture = (o: { reserve0?: bigint; depth?: bigint; snapshotBlock?: bigint; paused?: bigint; decimals?: bigint } = {}) => v4Fixture(
  [o.reserve0 ?? 59690168536518584288795n, 28940292033n, 78796397255653201970872n, -276434, 2973670129869840919n, o.snapshotBlock ?? 1n],
  [988511n, o.depth ?? 988181911n], [o.decimals ?? 18n, 6n, o.paused ?? 0n, 0n]);

function pinBlock(now: number, block: number) {
  vi.useFakeTimers(); vi.setSystemTime(now * 1000);
  blockNumber.mockResolvedValue(block); blockHeader.mockResolvedValue({ hash: "0xabc", timestamp: now - 5 });
}
const USDU_NOW = 1_790_981_071, USDAF_NOW = 1_790_117_350;
const usdtContext = (now: number, price: number, overrides: Partial<PeggedAsset> = {}): LivePriceContext => ({ assetsById: new Map([["usdt-tether", {
  id: "usdt-tether", price, priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: now - 20, priceObservedAtMode: "upstream", ...overrides } as PeggedAsset]]) });
const usduContext = (overrides?: Partial<PeggedAsset>) => usdtContext(USDU_NOW, 0.999782, overrides), usdafContext = () => usdtContext(USDAF_NOW, 0.999914);

async function expectRejection(fetchPrice: typeof fetchUsduUniswapV3Price, ctx: LivePriceContext, reason: string) {
  expect(await fetchPrice(ctx)).toBeNull(); expect(ctx.lastRejectionReason).toBe(reason);
}

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

describe("pinned clocks", () => {
  const now = 1_800_000_000, at = now - 12, bridge = createDeuroBridgeFixtures(now);
  it.each([
    ["nusd-nexus", "usdc-circle", () => mockWave2Batch(WAVE2_NUSD_GOOD, wave2Head(at))],
    ["usdu-usdu-finance", "usdc-circle", () => rpcBatch.mockResolvedValue(WAVE2_USDU_POOL)],
    ["aid-gaib", "usdc-circle", () => createAidRedeemerFixture(now).mockHealthy()],
    ["deuro-deuro", "eurc-circle", () => bridge.mockHealthy()],
    ["deuro-deuro", "eurs-stasis", () => bridge.mockHealthy(bridge.eursState)],
    ["usdu-universal", "usdt-tether", usduFixture],
    ["usdaf-asymmetry", "usdt-tether", usdafFixture],
  ] as const)("keeps local_fetch on a %s / %s tie", async (id, parent, setup) => {
    vi.useFakeTimers(); vi.setSystemTime(now * 1000);
    blockNumber.mockResolvedValue(1); blockHeader.mockResolvedValue({ hash: "0xabc", timestamp: at });
    fetchEvmBlockTimestampMock.mockResolvedValue(at);
    setup();
    const asset = freshParent(parent, 1, "coingecko+kraken", { observedAt: at, priceObservedAtMode: "local_fetch" });
    expect((await fetchLiveOverrides([unpricedChild(id), asset])).get(id)).toMatchObject({ observedAt: at, observedAtMode: "local_fetch" });
  });
});

describe("Universal USD exact Uniswap v3 recovery", () => {
  const NOW = USDU_NOW;
  const context = usduContext;
  beforeEach(() => { pinBlock(NOW, 26107704); usduFixture(); });

  it("normalizes the bounded executable sell quote with fresh tracked USDT and conservative provenance", async () => {
    const result = await fetchUsduUniswapV3Price(context());
    expect(result).toMatchObject({ source: "uniswap-v3-exact", confidence: "fallback", observedAt: NOW - 20, observedAtMode: "upstream" });
    expect(result?.price).toBeCloseTo(1.000298588359182, 12);
    expect(isPublicImpactCircuitKey(usduUniswapV3Provider.liveCircuitSource!)).toBe(false);

    const localParent = await fetchUsduUniswapV3Price(context({ priceSource: "binance", priceObservedAtMode: "local_fetch" }));
    expect(localParent).toMatchObject({ observedAt: NOW - 20, observedAtMode: "local_fetch" });
  });
  it("limits recovery to Universal USD rather than other USDU deployments", () => {
    expect(usduUniswapV3Provider.matches("usdu-universal")).toBe(true);
    expect(usduUniswapV3Provider.matches("usdu-unitas")).toBe(false);
    expect(usduUniswapV3Provider.matches("usdu-usdu-finance")).toBe(false);
  });
  it.each([
    ["identity", { 0: encode("address", [USDU]) }],
    ["identity", { 3: encode("uint256", [500n]) }],
    ["identity", { 4: encode("address", [USDU]) }],
    ["identity", { 8: encode("uint256", [18n]) }],
    ["identity", { 20: encode("address", [USDU]) }],
    ["pool-state", { 6: encode("uint160,int24,uint16,uint16,uint16,uint8,bool", [SQRT, -7, 0, 1, 1, 68, false]) }],
    ["pool-state", { 7: encode("uint256", [0n]) }],
    ...[10, 11, 12, 13, 14].map((index) => ["execution-disabled", { [index]: encode("bool", [true]) }] as const),
    ["execution-disabled", { 15: encode("address", ["0x0000000000000000000000000000000000000000"]) }],
    ["inventory", { 16: encode("uint256", [9999n * 10n ** 6n]) }],
    ["quote-depth", { 17: encode("uint256", [99956810760n]) }],
    ["quote-depth", { 19: quoteResult([90000000000n, DEPTH_SQRT, 1, 140000n]) }],
    ["quote-depth", { 19: quoteResult([106000000000n, DEPTH_SQRT, 1, 140000n]) }],
    ["quote-depth", { 18: quoteResult([1000516701n, SQRT, 0, 100000n]) }],
    ["tvl-floor", { 16: encode("uint256", [10000n * 10n ** 6n]), 17: encode("uint256", [30000n * 10n ** 6n]),
      18: quoteResult([200000000n, SMALL_SQRT, 0, 100000n]),
      19: quoteResult([20000000000n, DEPTH_SQRT, 1, 140000n]) }],
    ["state-malformed", { 6: encode("uint256", [1n]) }],
  ] as const)("fails closed for %s", async (reason, overrides) => {
    usduFixture(overrides); const ctx = context();
    await expectRejection(fetchUsduUniswapV3Price, ctx, `uniswap-v3-exact:${reason}`);
  });
  it("does not substitute nominal par when the tracked parent is missing", async () => {
    const ctx = context(); ctx.assetsById.clear(); await expectRejection(fetchUsduUniswapV3Price, ctx, "uniswap-v3-exact:parent-unavailable"); expect(blockNumber).not.toHaveBeenCalled();
  });
  it("expires a dependency that becomes stale during execution", async () => {
    blockHeader.mockResolvedValueOnce({ hash: "0xa", timestamp: NOW - 5 }).mockImplementationOnce(async () => {
      vi.setSystemTime((NOW + 280) * 1000); return { hash: "0xa", timestamp: NOW - 5 };
    });
    const ctx = context(); await expectRejection(fetchUsduUniswapV3Price, ctx, "uniswap-v3-exact:dependency-age");
  });
  it("propagates cancellation instead of returning a price", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(fetchUsduUniswapV3Price(context(), controller.signal)).rejects.toThrow();
  });
});

describe.each([
  { id: "usdu-universal", source: "uniswap-v3-exact", provider: usduUniswapV3Provider, fetchPrice: fetchUsduUniswapV3Price, fixture: usduFixture, runtime: reviewedRuntime,
    context: usduContext, NOW: USDU_NOW, block: 26107704, missingState: null, incumbentPrice: 1.001 },
  { id: "usdaf-asymmetry", source: "uniswap-v4-exact", provider: usdafUniswapV4Provider, fetchPrice: fetchUsdafUniswapV4Price, fixture: usdafFixture, runtime: usdafReviewedRuntime,
    context: usdafContext, NOW: USDAF_NOW, block: 1, missingState: ["0x"], incumbentPrice: 0.99 },
])("$id shared exact-pool guards", ({ id, source, provider, fetchPrice, fixture, runtime, context, NOW, block, missingState, incumbentPrice }) => {
  const rejects = (reason: string, ctx = context()) => expectRejection(fetchPrice, ctx, `${source}:${reason}`);
  beforeEach(() => { pinBlock(NOW, block); fixture(); });
  it("rejects changed reviewed runtime and missing or malformed state", async () => {
    rpcBatch.mockResolvedValue(["0x1234", ...runtime.slice(1).map((r) => r.code)]);
    const ctx = context(); await rejects("runtime-code", ctx);
    rpcBatch.mockResolvedValueOnce(runtime.map((r) => r.code)).mockResolvedValueOnce(missingState);
    await rejects("state-unavailable", ctx);
  });
  it.each([-300, 1])("rejects a parent or block clock at %ss", async (offset) => {
    const ctx = context(); ctx.assetsById.get("usdt-tether")!.priceObservedAt = NOW + offset;
    expect(await fetchPrice(ctx)).toBeNull(); expect(rpcBatch).not.toHaveBeenCalled();
    blockHeader.mockResolvedValue({ hash: "0xabc", timestamp: NOW + offset }); await rejects("block-age");
  });
  it("rejects a reorganized pinned block", async () => {
    blockHeader.mockResolvedValueOnce({ hash: "0xa", timestamp: NOW - 5 }).mockResolvedValueOnce({ hash: "0xb", timestamp: NOW - 5 });
    await rejects("canonical-check");
  });
  it("never replaces a publishable incumbent", async () => {
    const asset = { id, price: incumbentPrice, priceSource: "coingecko", priceObservedAt: NOW, priceObservedAtMode: "upstream" } as PeggedAsset;
    expect(await provider.fetchLivePrice?.(asset, context())).toBeNull(); expect(rpcBatch).not.toHaveBeenCalled();
  });
});

describe("USDS primary Uniswap v4", () => {
  const NOW = 1_798_225_680, mark = { price: 0.9993, observedAt: NOW - 10 }, head = { hash: "0xabc", timestamp: NOW - 5 }, codes = usdafReviewedRuntime.map((r) => r.code);
  const fixture = (o: { reserve0?: bigint; impact?: bigint; quotes?: bigint[]; words?: readonly bigint[]; custom?: boolean; snapshot?: bigint } = {}) => v4Fixture(
    [o.reserve0 ?? 17_574_200_000_000n, 32_433_087n * 10n ** 18n, 79_212_432_687_086_885_429_136_023_637_042_597n, 276318, 66_623_789_772_228_902_534_879n, o.snapshot ?? 26_709_355n, o.custom],
    o.quotes ?? [1_000_524n, o.impact ?? 100_052_278_416n, 999_464_000_000_000_000n], [...(o.words ?? [6n, 18n, 0n, 0n])]);
  beforeEach(() => { pinBlock(NOW, 26_709_355); fixture(); });
  it("converts through Bitstamp USDT/USD and fails closed on pool, dependency, reorg and deadline guards", async () => {
    const ok = await fetchUsdsUniswapV4Price(mark);
    expect(blockNumber.mock.calls[0]?.[1]?.deadlineMs).toBe(NOW * 1000 + 12_000);
    for (const [, calls, options] of rpcBatch.mock.calls) {
      expect(options).toMatchObject({ deadlineMs: NOW * 1000 + 12_000, strictEnvelope: true });
      for (const call of calls) expect(call.params[1]).toEqual({ blockHash: head.hash, requireCanonical: true });
    }
    expect(ok).toMatchObject({ kind: "ok", value: { blockTimestamp: NOW - 5, quote: { observedAt: NOW - 10, poolKey: USDS_UNISWAP_V4_POOL_KEY, upstreamKeys: USDS_UNISWAP_V4_UPSTREAM_KEYS } } });
    expect(ok.value.quote!.price).toBeCloseTo(((1.000524 + 1 / 0.999464) / 2) * 0.9993, 9);
    for (const [options, rejectionReason] of [[{ reserve0: 500_000_000_000n }, "insufficient-depth"], [{ impact: 98_000_000_000n }, "quote-impact"],
      [{ impact: 17_574_200_000_000n }, "quote-bounds"],
      [{ words: [6n, 18n, 1n, 0n] }, "execution-disabled"], [{ words: [6n, 18n, 0n, 1n] }, "execution-disabled"], [{ custom: true }, "pool-state"], [{ snapshot: 1n }, "pool-state"]] as const) {
      fixture(options); expect(await fetchUsdsUniswapV4Price(mark)).toEqual({ kind: "no-data", value: { quote: null, rejectionReason } });
    }
    fixture();
    for (const bad of [null, { price: 1, observedAt: NOW - 301 }, { price: 1, observedAt: NOW + 1 }]) expect((await fetchUsdsUniswapV4Price(bad)).kind).toBe("upstream-error");
    blockHeader.mockResolvedValueOnce({ hash: "0xa", timestamp: NOW - 5 });
    expect(await fetchUsdsUniswapV4Price(mark)).toMatchObject({ kind: "upstream-error", reason: "canonical-check" });
    for (const [price, rejectionReason] of [[0.01, "tvl-floor"], [20_000, "price-invalid"]] as const) {
      expect((await fetchUsdsUniswapV4Price({ ...mark, price })).value).toEqual({ quote: null, rejectionReason });
    }
  });
  it.each([["impact", 1, 99_000_000_000n, -1n], ["impact", 1, 101_000_000_000n, 1n],
    ["spread", 2, 990_000_000_000_000_000n, -1n], ["spread", 2, 1_010_000_000_000_000_000n, 1n]] as const)(
    "admits exact 1%% %s (quote %i at %s) but not %s raw unit", async (_, index, edge, step) => {
      const quotes = [1_000_000n, 100_000_000_000n, 10n ** 18n];
      for (const [quote, expected] of [[edge, ["ok", undefined]], [edge + step, ["no-data", "quote-impact"]]] as const) {
        quotes[index] = quote; fixture({ quotes });
        const { kind, value } = await fetchUsdsUniswapV4Price(mark);
        expect([kind, value.rejectionReason]).toEqual(expected);
      }
    });
  it("rejects unreviewed runtime, unusable state and expired clocks as upstream errors", async () => {
    const rejects = async (reason: string) => expect(await fetchUsdsUniswapV4Price(mark)).toMatchObject({ kind: "upstream-error", value: { quote: null }, reason });
    for (const timestamp of [NOW - 301, NOW + 1]) { blockHeader.mockResolvedValueOnce({ ...head, timestamp }); await rejects("block-age"); }
    for (const bad of [null, ["0x1234", ...codes.slice(1)]]) { rpcBatch.mockResolvedValueOnce(bad); await rejects("runtime-code"); }
    for (const [rows, reason] of [[null, "state-unavailable"], [["0x"], "state-unavailable"], [Array(8).fill(encode("uint256", [1n])), "state-malformed"]] as const) {
      rpcBatch.mockResolvedValueOnce(codes).mockResolvedValueOnce(rows); await rejects(reason);
    }
    fixture({ words: [18n, 18n, 0n, 0n] }); await rejects("decimals"); fixture();
    // Only the pool's own expired block is a read failure, even when the mark expires with it.
    for (const [blockAge, markAge, kind, rejectionReason] of [[5, 300, "no-data", "dependency-age"], [300, 10, "upstream-error", "block-age"], [300, 300, "upstream-error", "block-age"]] as const) {
      const aging = { ...head, timestamp: NOW - blockAge };
      vi.setSystemTime(NOW * 1000);
      blockHeader.mockResolvedValueOnce(aging).mockImplementationOnce(async () => { vi.setSystemTime((NOW + 1) * 1000); return aging; });
      expect(await fetchUsdsUniswapV4Price({ ...mark, observedAt: NOW - markAge })).toMatchObject({ kind, value: { quote: null, rejectionReason } });
    }
  });
  it("enters at the caller's second, so a rollover reads the pool instead of failing it", async () => {
    const aging = { ...mark, observedAt: NOW - 300 }; vi.setSystemTime((NOW + 1) * 1000);
    expect((await fetchUsdsUniswapV4Price(aging)).kind).toBe("upstream-error"); expect(blockNumber).not.toHaveBeenCalled();
    expect(await fetchUsdsUniswapV4Price(aging, undefined, undefined, NOW)).toEqual({ kind: "no-data", value: { quote: null, rejectionReason: "dependency-age" } });
    expect(rpcBatch).toHaveBeenCalledTimes(2);
  });
  it("rejects extra return words or an undecodable flag and propagates caller cancellation", async () => {
    const rows = await rpcBatch.getMockImplementation()!("ethereum", [{ method: "eth_call", params: [] }]) as string[];
    const badCustomFlag = rows[0]!.slice(0, 2 + 13 * 64 - 1) + "2" + rows[0]!.slice(2 + 13 * 64);
    for (const [index, bad] of [...[0, 1, 4].map((i) => [i, rows[i] + "0".repeat(64)] as const), [0, badCustomFlag] as const]) {
      rpcBatch.mockResolvedValueOnce(codes).mockResolvedValueOnce(rows.map((r, i) => i === index ? bad : r));
      expect((await fetchUsdsUniswapV4Price(mark)).value).toEqual({ quote: null, rejectionReason: "state-malformed" });
    }
    const slot = new AbortController(), reason = new Error("slot cancelled");
    rpcBatch.mockImplementationOnce(async (_, __, options) => {
      expect(options.signal).toBe(slot.signal);
      slot.abort(reason);
      return null;
    });
    await expect(fetchUsdsUniswapV4Price(mark, slot.signal)).rejects.toBe(reason);
  });
  // The deadline covers all five reads, including a late but otherwise valid closing header.
  it.each([[0, true], [1, true], [2, true], [3, true], [4, true], [0, false], [1, false], [2, false], [3, false], [4, false]] as const)(
    "reports the spent RPC budget at read %i (missing: %s)", async (stage, missing) => {
      let read = 0;
      for (const mock of [blockNumber, blockHeader, rpcBatch] as Mock[]) {
        const respond = mock.getMockImplementation()!;
        mock.mockImplementation(async (...args) => {
          if (read++ !== stage) return respond(...args);
          vi.setSystemTime(NOW * 1000 + 12_000); return missing ? null : respond(...args); });
      }
      expect(await fetchUsdsUniswapV4Price(mark)).toMatchObject({ kind: "upstream-error", reason: "deadline-exceeded" });
      expect(read).toBe(stage + 1);
    });
});

describe("USDaf exact Uniswap v4 recovery", () => {
  const NOW = USDAF_NOW;
  const context = usdafContext;
  beforeEach(() => { pinBlock(NOW, 1); usdafFixture(); });

  it("recovers the registered USDaf deployment with trusted USDT normalization and conservative provenance", async () => {
    expect(usdafUniswapV4Provider.matches("usdaf-asymmetry")).toBe(true);
    expect(usdafUniswapV4Provider.matches("usdt-tether")).toBe(false);
    const { TRACKED_META_BY_ID } = await vi.importActual<typeof import("@shared/lib/stablecoins/registry")>("@shared/lib/stablecoins/registry");
    expect(TRACKED_META_BY_ID.get("usdaf-asymmetry")?.contracts).toContainEqual(expect.objectContaining({
      chain: "ethereum", address: "0x9cf12ccd6020b6888e4d4c4e4c7aca33c1eb91f8", decimals: 18,
    }));
    expect(await fetchUsdafUniswapV4Price(context())).toMatchObject({ price: 0.988425988054, source: "uniswap-v4-exact",
      confidence: "fallback", observedAt: NOW - 20, observedAtMode: "upstream" });
    expect(isPublicImpactCircuitKey(usdafUniswapV4Provider.liveCircuitSource!)).toBe(false);
  });
  it.each([
    { options: { reserve0: 10_000n * 10n ** 18n }, reason: "tvl-floor" },
    { options: { depth: 900_000_000n }, reason: "quote-depth" },
    { options: { snapshotBlock: 2n }, reason: "pool-state" },
    { options: { paused: 1n }, reason: "execution-disabled" },
    { options: { decimals: 6n }, reason: "decimals" },
  ])("rejects $reason without relaxing the guard", async ({ options, reason }) => {
    usdafFixture(options); const ctx = context();
    await expectRejection(fetchUsdafUniswapV4Price, ctx, `uniswap-v4-exact:${reason}`);
  });
  it("rejects ABI-incomplete state even when every result is a valid word", async () => {
    rpcBatch.mockResolvedValueOnce(usdafReviewedRuntime.map((r) => r.code))
      .mockResolvedValueOnce(Array(7).fill(encode("uint256", [1n])));
    const ctx = context();
    await expectRejection(fetchUsdafUniswapV4Price, ctx, "uniswap-v4-exact:state-malformed");
  });
});

describe("pinned Ethereum runtime contract", () => {
  const NOW = 1_790_981_071;
  const CODE = "0x6000", WORD = `0x${"0".repeat(64)}`, maxBlockAgeSec = 90;
  const REVIEWED_RUNTIME = [["0x0000000000000000000000000000000000000001", keccak256(CODE)]] as const;
  const context: LivePriceContext = { assetsById: new Map() };
  const reject = vi.fn((_reason: string): null => null);

  const fetchState = (signal?: AbortSignal) => fetchCanonicalPinnedEthereumState({
    mode: "number", context, signal, reject, maxBlockAgeSec, reviewedCodeHashes: REVIEWED_RUNTIME,
    buildCalls: (_tag, call) => [call(REVIEWED_RUNTIME[0][0], "0x12345678")],
  });

  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000);
    blockNumber.mockResolvedValue(42);
    blockHeader.mockResolvedValue({ number: 42, hash: "0xabc", timestamp: NOW - maxBlockAgeSec + 1 });
    rpcBatch.mockResolvedValue([CODE]);
  });

  it("admits reviewed runtime at the last fresh second and pins its block identity", async () => {
    rpcBatch.mockResolvedValueOnce([CODE]).mockResolvedValueOnce([WORD]);
    const pinned = await fetchState();
    expect(pinned).toEqual({ block: 42, blockTs: NOW - maxBlockAgeSec + 1, callResults: [WORD] });
    for (const [, calls] of rpcBatch.mock.calls) expect(calls[0].params[1]).toBe("0x2a");
    expect(blockHeader).toHaveBeenLastCalledWith("ethereum", 42, expect.anything());
    expect(reject).not.toHaveBeenCalled();
  });
  it.each([NOW - maxBlockAgeSec, NOW + 1])("rejects an invalid block timestamp %s before reading runtime", async (timestamp) => {
    blockHeader.mockResolvedValue({ number: 42, hash: "0xabc", timestamp });
    expect(await fetchState()).toBeNull();
    expect(reject).toHaveBeenCalledWith("block-age");
    expect(rpcBatch).not.toHaveBeenCalled();
  });
  it("rejects a missing block number without attempting pinned reads", async () => {
    blockNumber.mockResolvedValue(null);
    expect(await fetchState()).toBeNull();
    expect(reject).toHaveBeenCalledWith("block-unavailable");
    expect(blockHeader).not.toHaveBeenCalled();
  });
  it.each([null, [], ["0x6001"], ["0x1"], ["0xzz"], [1]])("rejects unavailable, changed or malformed runtime %j", async (codes) => {
    rpcBatch.mockResolvedValue(codes);
    expect(await fetchState()).toBeNull();
    expect(reject).toHaveBeenCalledWith("runtime-code");
    expect(rpcBatch).toHaveBeenCalledTimes(1);
  });
  it("propagates cancellation rather than accepting reviewed runtime", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(fetchState(controller.signal)).rejects.toThrow();
    expect(reject).not.toHaveBeenCalled();
  });
});
