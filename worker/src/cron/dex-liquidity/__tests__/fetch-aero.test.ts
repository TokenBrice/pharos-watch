import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, parseAbiParameters } from "viem/utils";

// The code double returns the pinned hash itself, so hashing is the identity.
vi.mock("viem/utils", async (io) => ({ ...(await io<typeof import("viem/utils")>()), keccak256: (code: string) => code }));
vi.mock("../../../lib/evm-rpc", async (io) => ({...(await io<object>()), fetchEvmBlockHeaderAtTag: vi.fn(), fetchEvmBlockHeader: vi.fn(), fetchEvmCodeAtBlock: vi.fn(), fetchEvmCallHexAtBlock: vi.fn(), fetchEvmMulticall3Aggregate3AtBlock: vi.fn() }));

import * as rpc from "../../../lib/evm-rpc";
import { AERO_DEPLOYMENTS } from "@shared/lib/dex-aero-deployments";
import { AERO_CHAINS, aeroBaseFeeBps, createAeroSugarSweep, fetchAeroBasicPools, fetchAeroSlipstreamPools } from "../fetch-aero";
import { convertToGtNewPools, extractPriceObservations } from "../../../lib/dex-api-pool-shaping";
import { buildDexDirectApiFetchers } from "../orchestrator-phases/direct-api";
import { buildChainAddressKey } from "../../../lib/dex-liquidity-token-resolution";

// The deployed `Lp` layout, kept apart from the fetcher's copy; only fields these tests set are named.
const LPS = parseAbiParameters("(address lp, string, uint8, uint256, int24 poolType, int24 tick, uint160 sqrtRatio, address token0, uint256 reserve0, uint256, address token1, uint256 reserve1, uint256, address, uint256, bool, address, address factory, uint256, address, uint128, uint256 poolFee, uint256, uint256, uint256, uint48, address, uint48 windowStart, uint48 windowEnd, int24, int24 windowCloseTick, uint256 windowSwapCount, uint256 windowVolume0, uint256 windowVolume1, uint256, uint256, uint256 windowMevVolume0, uint256, uint256, uint256)[]");
const STABLE_FACTORY = "0x78589e876edcebdce72ee3436ab3c9ad3a7cef2d", VOLATILE_FACTORY = "0x8e6a9fcd1d638cc760ffba397605fe3355de76d2";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", USDT = "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2";
const WETH = "0x4200000000000000000000000000000000000006", ALUSDB = "0x877014e29182684b967647846c4966435c200001";
const id = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const OTHER = id(0xaa), CL = id(0xc1), STABLE = id(0xb1), VOLATILE = id(0xb2), TAPE = id(0x7a);
const NOW = 1_798_421_454, E6 = 10n ** 6n, E18 = 10n ** 18n;
const TOKENS: Record<string, [string, number]> = { [USDC]: ["USDC", 6], [USDT]: ["USDT", 6], [WETH]: ["WETH", 18], [ALUSDB]: ["alUSDb", 18], [OTHER]: ["OTHER", 18] };
const prices = new Map([["usdc-circle", 1], ["usdt-tether", 0.98]]);
const mock = vi.mocked(rpc);
const hex = (type: string, value: unknown) => encodeAbiParameters(parseAbiParameters(type), [value]);
const slot0 = (price: bigint, tick: number) => encodeAbiParameters(parseAbiParameters("uint160, int24, uint16"), [price, tick, 1]);
const uint = (value: bigint) => hex("uint256", value), address = (value: unknown) => hex("address", value);
const tracked = (chain = "base") => new Map([[USDC, "usdc-circle"], [USDT, "usdt-tether"], [ALUSDB, "alusdb-alchemix"]].map(([token, coin]) => [buildChainAddressKey(chain, token!), coin!]));
const deployment = (chain: string) => AERO_DEPLOYMENTS.find((row) => row.chain === chain)!;
const CL_FACTORY = deployment("base").clFactories[0]!;

type Row = Record<string, unknown>;
type Reads = Record<string, `0x${string}` | null>;
const encodeRow = (row: Row) => LPS[0].components.map((field) => "name" in field ? row[field.name] : { address: OTHER, string: "", bool: false }[field.type as string] ?? 0n);
const windowed = { windowStart: NOW - 86_400, windowEnd: NOW, windowSwapCount: 9n };
const cl = (row: Row = {}): Row => ({...windowed, lp: CL, factory: CL_FACTORY, poolType: 1, tick: 5, windowCloseTick: 5, sqrtRatio: 1n << 96n, poolFee: 9_999n, token0: USDC, token1: USDT, reserve0: 2_000_000n * E6, reserve1: 1_000_000n * E6, windowVolume0: 300n * E6, windowVolume1: 200n * E6, windowMevVolume0: 100n * E6, ...row });
const stable = (row: Row = {}): Row => ({ ...cl(), lp: STABLE, factory: STABLE_FACTORY, poolType: 0, reserve0: 500_000n * E6, reserve1: 400_000n * E6, windowCloseTick: 0, ...row });
const volatile = (row: Row = {}): Row => ({ ...stable(), lp: VOLATILE, factory: VOLATILE_FACTORY, poolType: -1, token0: WETH, token1: USDC, reserve0: 100n * E18, reserve1: 240_000n * E6, windowVolume0: E18, windowVolume1: 2_300n * E6, ...row });

/** Serves one chain; `reads` overrides multicall labels and the rest have no block. */
function world(rows: Row[], reads: Reads = {}, chain = "base", timestamp = NOW) {
  const header = { number: 100, hash: "0xabc" as const, timestamp }; mock.fetchEvmBlockHeaderAtTag.mockImplementation(async (name, _tag, options) => name === chain && timestamp >= options!.minTimestampSec! && timestamp <= Date.now() / 1000 + options!.maxFutureSkewSec! ? header : null); mock.fetchEvmBlockHeader.mockResolvedValue(header); mock.fetchEvmCodeAtBlock.mockResolvedValue(deployment(chain).sugarCodeHash);
  mock.fetchEvmCallHexAtBlock.mockImplementation(async (_chain, _to, data) => {
    const [limit, offset] = [10, 74].map((at) => Number(`0x${data.slice(at, at + 64)}`)) as [number, number]; return encodeAbiParameters(LPS, [rows.slice(offset, offset + limit).map(encodeRow)] as never);
  });
  mock.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (_chain, calls) => calls.map(({ label, target }) => {
    const row = rows.find(({ lp }) => label.startsWith(lp as string));
    const value = label in reads ? reads[label]!
      : label === "count" ? uint(BigInt(rows.length))
      : label.endsWith("-pools") ? uint(BigInt(rows.filter(({ factory }) => factory === target).length))
      : label.endsWith("-tape") ? address(TAPE)
      : label.endsWith("-decimals") ? hex("uint8", TOKENS[target]![1])
      : label.endsWith("-symbol") ? hex("string", TOKENS[target]![0])
      : label.endsWith("-caller") ? address(row!.factory)
      : label.includes("-fee-") ? hex("uint24", 100) : null;
    return { label, success: value != null, returnData: value ?? "0x" };
  }));
  return createAeroSugarSweep({ chainAddressToId: tracked(chain), trackedStablecoinPrices: prices });
}
const others = (chain = "base") => AERO_CHAINS.filter((name) => name !== chain).map((name) => `${name}:block-unavailable`);
const read = async (sweep: ReturnType<typeof world>) => {
  const [slipstream, basic] = [await fetchAeroSlipstreamPools(sweep), await fetchAeroBasicPools(sweep)]; const own = (errors: string[]) => errors.filter((error) => !error.endsWith(":block-unavailable")); return { slipstream, basic, errors: [own(slipstream.errors), own(basic.errors)], pools: [...slipstream.pools, ...basic.pools] };
};
const run = (...args: Parameters<typeof world>) => read(world(...args));

beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(NOW * 1000); });
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); });

it("converts tick-spacing base fees from pips and rejects malformed values", () => { expect([100, 500, 20_000, 0, null, 1_000_001].map(aeroBaseFeeBps)).toEqual([1, 5, 200, null, null, null]); });

describe("Aero Sugar sweep", () => {
  it.each(["base", "ink", "elysium"])("reads %s once at one pinned block for both adapters", async (chain) => {
    const factory = deployment(chain).clFactories[0]!; const { slipstream, basic } = await run([cl({ factory }), cl({ factory, lp: id(1), token0: WETH, token1: OTHER }), stable()], {}, chain);
    expect(slipstream.pools).toEqual([{
      source: "aero-slipstream", chain, poolAddress: CL, factoryAddress: factory, poolType: "aero-slipstream-1bp",
      tokens: [{ address: USDC, symbol: "USDC", decimals: 6, priceUsd: undefined }, { address: USDT, symbol: "USDT", decimals: 6, priceUsd: undefined }],
      price: 1, ratioObservedAtSec: NOW, tvlUsd: 2_980_000, feeRate: 0.0001, tickSpacing: 1, balances: [2_000_000, 1_000_000],
      // Mean of $300 and $196: each side already holds both legs and MEV flow.
      volume24hUsd: 248, volumeObservedAtSec: NOW,
    }]);
    expect(basic.pools).toHaveLength(1);
    // The window's end replaces the run clock on either side, and a missing end is never filled from it.
    const clock = (runSec: number, pools = slipstream.pools) => convertToGtNewPools(pools, tracked(chain), new Map(), undefined, prices, undefined, runSec).get("usdc-circle")![0]!.volumeObservedAtSec; expect([clock(NOW + 60), clock(NOW - 60), clock(NOW, [{ ...slipstream.pools[0]!, volumeObservedAtSec: undefined }])]).toEqual([NOW, NOW, null]);
    expect(rpc.fetchEvmBlockHeaderAtTag).toHaveBeenCalledTimes(AERO_CHAINS.length); const pinned = [rpc.fetchEvmCodeAtBlock, rpc.fetchEvmCallHexAtBlock, rpc.fetchEvmMulticall3Aggregate3AtBlock].flatMap((fn) => vi.mocked(fn).mock.calls as unknown[][]); expect(pinned.every((call) => (call.at(-1) as rpc.EvmRpcOptions).stateBlockHash === "0xabc")).toBe(true);
    for (const result of [slipstream, basic]) { expect(result).toMatchObject({ ok: true, degraded: true, errors: others(chain), degradedChains: AERO_CHAINS.filter((name) => name !== chain) }); }
  });

  it("wires both registered adapters to one sweep", async () => {
    world([cl(), stable()]); const adapters = buildDexDirectApiFetchers({ db: {} as D1Database, graphApiKey: null, chainAddressToId: tracked(), symbolToChainScopedIds: new Map(), stablecoinPriceById: prices }).filter(({ circuitKey }) => circuitKey.startsWith("aero-"));
    const results = [await adapters[0]!.fn(), await adapters[1]!.fn()]; expect(results.map(({ pools }) => pools.map((pool) => pool.source))).toEqual([["aero-slipstream"], ["aero-basic"]]); expect(rpc.fetchEvmBlockHeaderAtTag).toHaveBeenCalledTimes(AERO_CHAINS.length);
  });

  it("keys the tier by the pool's own factory", async () => {
    const [merged, lite] = deployment("arc").clFactories as [string, string]; const { pools } = await run([cl({ factory: merged, poolType: 100 }), cl({ factory: lite, lp: id(2), poolType: 100 })], { [`${merged}-fee-100`]: hex("uint24", 3_000), [`${lite}-fee-100`]: hex("uint24", 500) }, "arc"); expect(pools.map((pool) => pool.poolType)).toEqual(["aero-slipstream-30bp", "aero-slipstream-5bp"]);
  });

  it.each<[string, Row, Reads, number | null]>([
    ["unenrolled", { windowStart: 0, windowEnd: 0, windowVolume0: 0n, windowVolume1: 0n, windowSwapCount: 0n }, { [`${CL}-caller`]: address(id(0)) }, null],
    ["short window", { windowStart: NOW - 60 }, {}, null],
    ["old window", { windowStart: NOW - 86_401, windowEnd: NOW - 1 }, {}, null],
    ["tape behind the tick", { windowCloseTick: 4 }, {}, null],
    ["no swaps", { windowVolume0: 0n, windowVolume1: 0n, windowSwapCount: 0n }, {}, 0],
    ["swaps without volume", { windowVolume0: 0n, windowVolume1: 0n }, {}, null],
    ["one empty side", { windowVolume1: 0n }, {}, null],
    ["volume without swaps", { windowSwapCount: 0n }, {}, null],
    ["tiny flow", { token0: OTHER, token1: USDC, windowVolume0: 1n, windowVolume1: 1n }, { [`${USDC}-decimals`]: hex("uint8", 18) }, 1e-18],
    ["one tracked side", { token0: WETH, windowVolume0: E18 }, {}, 196],
  ])("publishes the native 24h volume only when the tape proves it: %s", async (_name, row, reads, volume) => { expect((await run([cl(row)], reads)).pools[0]!.volume24hUsd).toBe(volume); });

  it("requires the factory as the tape caller of a basic pool and names an unreadable tape", async () => {
    expect((await run([volatile()])).pools[0]!.volume24hUsd).toBe(2_300); expect((await run([volatile()], { [`${VOLATILE}-caller`]: address(OTHER) })).pools[0]!.volume24hUsd).toBeNull(); const { basic, errors } = await run([volatile()], { [`${VOLATILE_FACTORY}-tape`]: null }); expect([basic.pools[0]!.volume24hUsd, basic.warnings, errors]).toEqual([null, ["base:pool-tape-unreadable:1"], [[], []]]);
  });

  it.each<[string, Reads, (() => unknown)?]>([
    ["sugar-count-mismatch:0/1/1", {}, () => world([cl({ lp: id(0) })])],
    ["sugar-code-unavailable", {}, () => mock.fetchEvmCodeAtBlock.mockResolvedValue(null)],
    ["sugar-code-hash-mismatch", {}, () => mock.fetchEvmCodeAtBlock.mockResolvedValue("0x60")],
    ["sugar-count-unavailable", { count: null }],
    [`pool-count-unavailable:${CL_FACTORY}`, { [`${CL_FACTORY}-pools`]: null }],
    [`pool-count-cap:${deployment("base").sugarAddress}:5001`, { count: uint(5_001n) }],
    ["sugar-page-unavailable:0", {}, () => mock.fetchEvmCallHexAtBlock.mockResolvedValue(null)],
    ["sugar-count-mismatch:1/1/2", { count: uint(2n) }],
    ["sugar-count-mismatch:1/2/2", {}, () => world([cl(), cl()])],
    [`sugar-count-mismatch:${CL_FACTORY}:1/2`, { [`${CL_FACTORY}-pools`]: uint(2n) }],
    ["sugar-block-changed", {}, () => mock.fetchEvmBlockHeader.mockResolvedValue({ number: 100, hash: "0xdef", timestamp: NOW })],
  ])("fails the chain closed on %s", async (reason, reads, arrange) => {
    const sweep = world([cl()], reads); arrange?.(); const { slipstream, pools, errors } = await read(sweep); expect([pools, errors, slipstream.ok]).toEqual([[], [[`base:${reason}`], [`base:${reason}`]], false]);
  });

  it.each([-73 * 3600, 3600])("refuses an opening head %s s from wall time before any state", async (offset) => {
    const result = await fetchAeroSlipstreamPools(world([cl({ sqrtRatio: 0n })], { [`${CL}-slot0`]: slot0(0n, 0) }, "base", NOW + offset)); expect(result).toMatchObject({ ok: false, pools: [], degradedChains: AERO_CHAINS }); expect(result.confirmedPricingOnlyInvalidations).toBeUndefined(); expect(rpc.fetchEvmCodeAtBlock).not.toHaveBeenCalled();
  });

  it("reads every page", async () => {
    const { pools } = await run(Array.from({ length: 151 }, (_, index) => cl({ lp: id(index + 1) }))); expect([pools.length, mock.fetchEvmCallHexAtBlock.mock.calls.length]).toEqual([151, 2]);
  });

  it("drops unreviewed factories and mistyped rows by name", async () => {
    const { pools, errors } = await run([cl(), cl({ lp: id(3), factory: OTHER }), stable({ poolType: -1 })]); const unreviewed = `base:sugar-unreviewed-factory:${OTHER}:1`; expect([pools.map((pool) => pool.poolAddress), errors]).toEqual([[CL], [[unreviewed], [unreviewed, "base:sugar-pool-type-mismatch:1"]]]);
  });

  it.each([["zero", { token1: id(0) }], ["identical", { token1: USDC }]])("names %s token legs, unlike an untracked pair", async (_name, row) => {
    const { pools, errors } = await run([cl(row), cl({ lp: id(6), token0: WETH, token1: OTHER }), stable()]); expect([pools.map((pool) => pool.poolAddress), errors]).toEqual([[STABLE], [["base:pool-state-unreadable:1"], []]]);
  });

  it.each([256n, 2n ** 255n])("refuses noncanonical token decimals (%s) without a pool or invalidation", async (word) => {
    const { slipstream, errors } = await run([cl(), cl({ lp: id(7), sqrtRatio: 0n })], { [`${USDT}-decimals`]: uint(word), [`${id(7)}-slot0`]: slot0(0n, 0) }); expect([slipstream.pools, slipstream.confirmedPricingOnlyInvalidations, errors]).toEqual([[], undefined, [["base:pool-state-unreadable:2"], []]]);
  });

  it.each<[number, number, number | null]>([[0, 5, null], [5, 5, 248], [5, 900_000, null]])("matches a tape closing at %s with the recovered slot0 tick %s", async (windowCloseTick, tick, volume) => {
    const { pools } = await run([cl({ sqrtRatio: 0n, tick: 0, windowCloseTick })], { [`${CL}-slot0`]: slot0(1n << 96n, tick) }); expect(pools).toMatchObject([{ price: 1, volume24hUsd: volume }]);
  });

  it("keeps a dust CL pool observed below the balance truncation", async () => {
    const { slipstream } = await run([cl({ token0: ALUSDB, token1: USDT, reserve0: 5n, reserve1: 0n, sqrtRatio: 1n << 96n })], { [`${CL}-${USDT}-balance`]: uint(0n) }); expect(slipstream.pools).toMatchObject([{ poolAddress: CL, balances: [0, 0] }]); expect(slipstream.pools[0]!.tvlUsd).toBeGreaterThan(0); expect(slipstream.confirmedPricingOnlyInvalidations).toBeUndefined();
  });

  it.each([[3_999n, 0], [4_000n, 1]])("warns by name at 80%% of the pool cap (%s)", async (count, warnings) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); await run([cl()], { count: uint(count) }); expect(warn.mock.calls.filter(([line]) => String(line).includes("dex_liquidity.aero_pool_count_near_cap"))).toHaveLength(warnings);
  });

  it("re-reads a zero CL reserve, because Sugar hides a reverted balance", async () => {
    const label = `${CL}-${USDT}-balance`, rows = [cl({ reserve1: 0n }), stable()]; expect((await run(rows, { [label]: uint(7n * E6) })).pools[0]!.balances).toEqual([2_000_000, 7]); const { slipstream, basic, errors } = await run(rows, { [label]: null }); expect([slipstream.pools, basic.pools.length, errors]).toEqual([[], 1, [["base:pool-state-unreadable:1"], []]]);
    expect((await run([stable()], { [`${USDT}-decimals`]: null })).errors).toEqual([[], ["base:pool-state-unreadable:1"]]);
  });

  it("invalidates only CL pools that pinned reads prove drained or unpriced", async () => {
    const drained = cl({ reserve0: 0n, reserve1: 0n }), unpriced = cl({ sqrtRatio: 0n }), state = `${CL}-slot0`, zero = uint(0n); const empty = { [`${CL}-${USDC}-balance`]: zero, [`${CL}-${USDT}-balance`]: zero }; const proof = [{ source: "aero-slipstream", chain: "base", poolAddress: CL, tokenAddresses: [USDC, USDT] }];
    for (const [row, reads, expected] of [[drained, empty, proof], [unpriced, { [state]: slot0(0n, 0) }, proof], [drained, { ...empty, [`${CL}-${USDT}-balance`]: null }, undefined], [unpriced, { [state]: null }, undefined], [drained, { ...empty, count: uint(3n) }, undefined]] as [Row, Reads, unknown][]) {
      const { slipstream, basic, errors } = await run([row, stable({ reserve0: 0n, reserve1: 0n })], reads); expect([slipstream.pools, slipstream.confirmedPricingOnlyInvalidations, errors[0]!.length, basic.confirmedPricingOnlyInvalidations]).toEqual([[], expected, expected ? 0 : 1, undefined]);
    }
  });

  it("bounds each unretried read below the chain budget and names the read that spent it", async () => {
    const budget = new AbortController(), sweep = world([cl()]); vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(budget.signal);
    mock.fetchEvmCallHexAtBlock.mockImplementation(async () => { vi.spyOn(Date, "now").mockReturnValue(NOW * 1000 + 20_003); budget.abort(); throw budget.signal.reason; });
    const { pools, errors } = await read(sweep); const reason = "base:chain-budget-exhausted:sugar-page-0:20003ms"; expect([pools, errors]).toEqual([[], [[reason], [reason]]]);
    const options = [mock.fetchEvmBlockHeaderAtTag, mock.fetchEvmCodeAtBlock, mock.fetchEvmMulticall3Aggregate3AtBlock, mock.fetchEvmCallHexAtBlock].map((fn) => (fn.mock.calls[0] as unknown[]).at(-1)); for (const option of options) expect(option).toMatchObject({ timeoutMs: 5_000, maxRetries: 0 });
  });

  it("names skipped chains and does not keep one caller's abort", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(10 * 60_000); const spent = await fetchAeroSlipstreamPools(world([])); now.mockReturnValue(NOW * 1000); expect(spent).toMatchObject({ ok: false, degradedChains: AERO_CHAINS, errors: AERO_CHAINS.map((chain) => `${chain}:run-budget-exhausted`) });
    expect(rpc.fetchEvmBlockHeaderAtTag).not.toHaveBeenCalled(); const sweep = world([stable()]); await expect(fetchAeroSlipstreamPools(sweep, AbortSignal.abort())).rejects.toThrow(); expect((await fetchAeroBasicPools(sweep)).pools).toHaveLength(1);
    // A clean empty census keeps ok=true, so failed siblings degrade only themselves.
    expect(await fetchAeroSlipstreamPools(sweep)).toMatchObject({ ok: true, pools: [], errors: others() });
  });
});

describe("Aero basic valuation", () => {
  const observations = (pools: Parameters<typeof extractPriceObservations>[0]) =>
    extractPriceObservations(pools, tracked(), new Map(), undefined, prices).size;

  it("prices volatile pools from x*y=k and stable pools from Solidly x^3*y+x*y^3=k", async () => {
    const { pools: [solidly, vol] } = await run([stable(), volatile()]); expect(solidly).toMatchObject({ source: "aero-basic", poolType: "aero-stable", feeRate: null, balances: [5e5, 4e5], tvlUsd: 892_000 }); expect(solidly!.price).toBeCloseTo((3 * 0.8 + 0.8 ** 3) / (1 + 3 * 0.8 ** 2), 12); expect(solidly).not.toHaveProperty("factoryAddress");
    expect(vol).toMatchObject({ poolType: "aero-volatile", price: 2_400 }); expect(vol!.tokens.map((token) => [token.symbol, token.priceUsd])).toEqual([["WETH", 2_400], ["USDC", undefined]]);
  });

  it("derives an unpriced stable leg without price observations", async () => {
    const skew = (3 * 0.2 + 0.2 ** 3) / (1 + 3 * 0.2 ** 2);
    for (const [r0, r1, spot, tvl] of [[500_000n, 500_000n, 1, 1e6], [1_000_000n, 200_000n, skew, 1e6 + 2e5 / skew]] as const) {
      const { pools } = await run([stable({ token1: ALUSDB, reserve0: r0 * E6, reserve1: r1 * E18 })]); expect(pools[0]!.price).toBeCloseTo(spot, 12); expect(pools[0]!.tvlUsd).toBeCloseTo(tvl, 4); expect([pools[0]!.ratioObservedAtSec, pools[0]!.tokens.map((token) => token.priceUsd), observations(pools)]).toEqual([undefined, [undefined, undefined], 0]);
    }
    expect((await run([stable({ token1: OTHER, reserve1: 500_000n * E18 })])).pools[0]!.tokens.map((token) => token.priceUsd)).toEqual([undefined, 1]);
  });

  it("keeps a zero side only when both sides are independently priced", async () => {
    const { pools } = await run([stable({ reserve1: 0n }), stable({ lp: id(4), token1: ALUSDB, reserve1: 0n }), stable({ lp: id(5), token0: ALUSDB, token1: OTHER })]); expect(pools).toMatchObject([{ poolAddress: STABLE, balances: [5e5, 0], tvlUsd: 5e5 }]); expect(observations(pools)).toBe(0);
  });
});
