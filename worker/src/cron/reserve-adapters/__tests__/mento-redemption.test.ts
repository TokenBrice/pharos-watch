import { encodeAbiParameters, toFunctionSelector } from "viem/utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import source from "@shared/data/stablecoins/coins/cusd-celo.json";
import gbpmSource from "@shared/data/stablecoins/coins/gbpm-mento.json";
import type { LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { TRACKED_SOURCE_COINS } from "@shared/lib/stablecoins/registry";
import {
  mentoSpreadToFeeBps,
  MENTO_POOL_SPREAD_FIXIDITY_SCALE,
  MENTO_GET_EXCHANGE_IDS_SELECTOR,
  MENTO_GET_POOL_EXCHANGE_SELECTOR,
  MENTO_POOL_EXCHANGE_ABI_PARAMETERS,
} from "@shared/lib/mento-contracts";
import { fetchMentoRedemptionMetadata as fetchRedemptionForAsset, MentoFxMarketClosedError } from "../mento-redemption";
import { fetchErc20TotalSupply, fetchOnchainMulticall3, fetchOnchainRateBps, fetchOnchainRawCall, fetchOnchainUint256 } from "../helpers";
import type { AdapterContext } from "../types";
import { pinnedBlockPlan, readObservationBlockHeader } from "../../../lib/reserve-observation/evm-observation-plan";
import { mentoFpmmIds } from "../../../lib/redemption-backstop-capacity/mento-phase";
import type * as HelpersModule from "../helpers";
import type * as ObservationPlanModule from "../../../lib/reserve-observation/evm-observation-plan";

import { brokerFixtureResponse, brokerGuardFixture, BROKER_FEED, BROKER_PRICING_MODULE } from "./reserve-adapter.test-support";
vi.mock("../helpers", async (original) => ({
  ...await original<typeof HelpersModule>(), fetchOnchainMulticall3: vi.fn(), fetchOnchainUint256: vi.fn(), fetchOnchainRawCall: vi.fn(),
  fetchOnchainRateBps: vi.fn(), fetchErc20TotalSupply: vi.fn(),
}));
vi.mock("../../../lib/reserve-observation/evm-observation-plan", async (original) => ({
  ...await original<typeof ObservationPlanModule>(),
  pinnedBlockPlan: vi.fn(),
  readObservationBlockHeader: vi.fn(),
}));
type RedemptionParams = NonNullable<LiveReserveAdapterParamsByKey["mento"]["redemption"]>;
const fetchMeta = (params: RedemptionParams, ctx?: AdapterContext, stablecoinId = source.id, signal = new AbortController().signal) =>
  fetchRedemptionForAsset(stablecoinId, params, signal, ctx);
const config = source.liveReservesConfig.params.redemption as Extract<RedemptionParams, { kind: "fpmm-pools" }>;
const liquity = gbpmSource.liveReservesConfig.params.redemption as Extract<RedemptionParams, { kind: "liquity-v2-cr" }>;
const pools = source.liveReservesConfig.params.redemption.pools;
const self = source.liveReservesConfig.params.redemption.selfTokenAddress;
const uint = (n: bigint) => encodeAbiParameters([{ type: "uint256" }], [n]);
const address = (a: string) => encodeAbiParameters([{ type: "address" }], [a as `0x${string}`]);
const limits = (decimals: number, bound = 500_000n * 10n ** 15n, flow = 0n) => encodeAbiParameters(
  [{ type: "int120" }, { type: "int120" }, { type: "uint8" }, { type: "uint32" }, { type: "uint32" }, { type: "int96" }, { type: "int96" }],
  [bound, bound * 2n, decimals, 1, 1, flow, flow],
);
const diagnosticRate = (tradingMode = 0, open = false, numerator = 1n, denominator = 1n) => encodeAbiParameters(
  [{ type: "uint256" }, { type: "uint256" }, { type: "uint8" }, { type: "bool" }, { type: "bool" }],
  [numerator, denominator, tradingMode, false, open],
);
const diagnosticOracle = "0x0000000000000000000000000000000000001001";
const hash = `0x${"12".repeat(32)}` as const;
const observedBlock = { chain: "celo", number: 123, timestamp: 1789431241, blockHash: hash };
const fxWeekendBlock = { chain: "celo", number: 456, timestamp: Date.UTC(2026, 9, 31, 12) / 1_000, blockHash: hash };
const weekendCtx = (observedBlock = fxWeekendBlock): AdapterContext => ({ requestCache: new Map(), observedBlock });
const fxWeekendReopen = Date.UTC(2026, 10, 1, 23) / 1_000;
function setupPlan() {
  vi.mocked(pinnedBlockPlan).mockImplementation(async ({ ctx }) => {
    const block = ctx?.observedBlock ?? observedBlock;
    return { observedBlock: block, ctx: { ...ctx, observedBlock: block } };
  });
  vi.mocked(readObservationBlockHeader).mockImplementation(async (_options, block) => ({
    hash, timestamp: observedBlock.timestamp, number: block === "latest" ? observedBlock.number : block,
  }));
}
function setup(change: Partial<Record<string, `0x${string}` | null>> = {}, outputReserve = 1_000_000_000n) {
  setupPlan();
  vi.mocked(fetchOnchainMulticall3).mockImplementation(async ({ calls }) => {
    const index = calls[0].contract.toLowerCase() === pools[0].poolAddress ? 0 : 1;
    const output = pools[index].counterAsset.address;
    const data: Partial<Record<string, `0x${string}` | null>> = {
      token0: address(index === 0 ? self : output), token1: address(index === 0 ? output : self),
      reserves: encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
        index === 0 ? [1_000_000_000n, outputReserve, 1n] : [outputReserve, 1_000_000_000n, 1n],
      ),
      balance: uint(outputReserve), inputBalance: uint(1_000_000_000n), decimals: uint(6n), inputDecimals: uint(18n), lp: uint(1n), protocol: uint(1n),
      inputLimits: limits(18), outputLimits: limits(6), unitQuote: uint(999800n * 10n ** 6n),
      oracle: address(diagnosticOracle), feed: address(BROKER_FEED), inverted: uint(index === 0 ? 0n : 1n),
      rate: diagnosticRate(), ...change,
    };
    return calls.map(({ label }) => ({ label, success: data[label] != null, returnData: data[label] ?? "0x" }));
  });
  vi.mocked(fetchOnchainUint256).mockResolvedValue(999_999_999n);
}
afterEach(() => vi.resetAllMocks());
describe("Mento spread fee conversion", () => {
  it("preserves fractional basis points", () => {
    expect(mentoSpreadToFeeBps(MENTO_POOL_SPREAD_FIXIDITY_SCALE / 4_000n)).toBe(2.5);
    expect(mentoSpreadToFeeBps(MENTO_POOL_SPREAD_FIXIDITY_SCALE / 25_000n)).toBe(0.4);
  });
});
describe("USDm V3 output pools", () => {
  const usdRate = { oracleAddress: diagnosticOracle, feedAddress: "0x0000000000000000000000000000000000001002" };
  const euroPools = (): typeof config => ({ ...config, pools: [
    { ...config.pools[0]!, counterAsset: { ...config.pools[0]!.counterAsset, assetId: "usdc-circle" } },
    { ...config.pools[1]!, counterAsset: { ...config.pools[1]!.counterAsset, assetId: "eurc-circle", usdRate } },
  ] });
  it("values a euro output through its oracle feed and keeps each pool's capacity and fee", async () => {
    setup({ usdOracle: address(diagnosticOracle), usdRate: diagnosticRate(0, true, 3n, 2n) });
    const { redemption } = await fetchMeta(euroPools());
    expect(redemption?.capacityUsd).toBeCloseTo(999.999999 * 2.5, 6);
    expect(redemption).toMatchObject({
      feeBps: 2,
      basketWeights: [{ assetId: "usdc-circle", weight: expect.closeTo(0.4, 10) }, { assetId: "eurc-circle", weight: expect.closeTo(0.6, 10) }],
      poolCapacities: [expect.objectContaining({ feeBps: 2 }), expect.objectContaining({ capacityUsd: expect.closeTo(1499.9999985, 6), feeBps: 2 })],
    });
  });
  it.each([
    { usdOracle: address(self), usdRate: diagnosticRate(0, true, 3n, 2n) },
    { usdOracle: address(diagnosticOracle), usdRate: diagnosticRate(1, true, 3n, 2n) },
  ])("withholds capacity when the output's USD rate is not the pool oracle's live rate (%#)", async (change) => {
    setup(change);
    await expect(fetchMeta(euroPools())).rejects.toThrow("output USD rate unavailable");
  });

  it("sums distinct six-decimal outputs below inventory, checks both directions at one block", async () => {
    setup();
    const result = await fetchMeta(config);
    expect(result.redemption).toMatchObject({
      capacityUsd: 1999.999998, feeBps: 2, routeStatus: "open",
      blockNumber: observedBlock.number, sourceTimestamp: observedBlock.timestamp,
    });
    expect(pinnedBlockPlan).toHaveBeenCalledTimes(1);
    for (const [options] of [...vi.mocked(fetchOnchainMulticall3).mock.calls, ...vi.mocked(fetchOnchainUint256).mock.calls]) {
      expect(options.ctx?.observedBlock?.number).toBe(123);
      expect(options.stateBlockHash).toBe(hash);
    }
  });
  it.each([
    ["token mismatch", { token1: address(self) }],
    ["unsynchronized input", { inputBalance: uint(1_000_000_001n) }],
    ["unsynchronized output", { balance: uint(1_000_000_001n) }],
    ["missing fee", { lp: null }],
    ["wrong decimals", { decimals: uint(18n) }],
    ["wrong input decimals", { inputDecimals: uint(6n) }],
    ["wrong output-limit decimals", { outputLimits: limits(18) }],
    ["wrong input-limit decimals", { inputLimits: limits(6) }],
    ["malformed uint", { unitQuote: "0x01" }],
    ["malformed reserves", { reserves: "0x01" }],
    ["malformed limits", { inputLimits: "0x01" }],
    ["no inventory", { balance: uint(0n) }],
    ["oracle failure", { unitQuote: null }],
    ["zero oracle quote", { unitQuote: uint(0n) }],
    ["excessive fee", { lp: uint(200n), protocol: uint(1n) }],
    ["output limit", { outputLimits: limits(6, 100n * 10n ** 15n) }],
    ["input limit", { inputLimits: limits(18, 100n * 10n ** 15n) }],
    ["unreset flow consumes headroom", { outputLimits: limits(6, 2000n * 10n ** 15n, -1500n * 10n ** 15n) }],
  ] as const)("fails closed for %s", async (_label, change) => {
    setup(change);
    await expect(fetchMeta(config)).rejects.toThrow();
  });
  function failUnitQuoteWith(selector: `0x${string}`, poolIndex?: number) {
    const implementation = vi.mocked(fetchOnchainMulticall3).getMockImplementation()!;
    vi.mocked(fetchOnchainMulticall3).mockImplementation(async (options) => {
      if (poolIndex != null && options.calls[0].contract.toLowerCase() !== pools[poolIndex].poolAddress.toLowerCase()) {
        return implementation(options);
      }
      const rows = await implementation(options);
      return rows?.map((row) => row.label === "unitQuote"
        ? { ...row, success: false, returnData: selector }
        : row) ?? null;
    });
  }
  it("keeps open pools measurable and publishes the pause when one pool is breaker-suspended", async () => {
    setup();
    failUnitQuoteWith("0x4ac30c22", 1);
    const result = await fetchMeta(config);
    expect(result.redemption).toMatchObject({
      capacityUsd: 999.999999, feeBps: 2, routeStatus: "open",
      routeStatusReason: expect.stringContaining("1 of 2 configured FPMM pool(s)"),
    });
  });
  it("publishes paused zero capacity when every configured pool is breaker-suspended", async () => {
    setup();
    failUnitQuoteWith("0x4ac30c22");
    const result = await fetchMeta(config);
    expect(result.redemption).toMatchObject({
      capacityUsd: 0, routeStatus: "paused", routeStatusSource: "onchain",
      routeStatusReason: expect.stringContaining("2 of 2"),
    });
  });
  it("names a measured FX market closure without emitting reserve-based capacity", async () => {
    setup();
    failUnitQuoteWith("0xa407143a");
    await expect(fetchMeta(config))
      .rejects.toBeInstanceOf(MentoFxMarketClosedError);
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });
  it.each([
    ["an uncovered asset", "cusd-celo", fxWeekendBlock.timestamp],
    ["an expired review", "chfm-mento", Date.UTC(2027, 10, 6, 12) / 1_000],
  ])("withholds a scheduled bound for %s at the pinned block", async (_reason, stablecoinId, timestamp) => {
    setup();
    failUnitQuoteWith("0xa407143a");
    await expect(fetchMeta(config, weekendCtx({ ...fxWeekendBlock, timestamp }), stablecoinId))
      .rejects.toBeInstanceOf(MentoFxMarketClosedError);
    expect(fetchOnchainMulticall3).toHaveBeenCalledTimes(1);
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });
  it.each([0, 1])("checks the same-block diagnostic and keeps trading mode %d effective on a weekend", async (mode) => {
    setup({ rate: diagnosticRate(mode, false, 2n, 1n), inputLimits: limits(18, 600n * 10n ** 15n) });
    failUnitQuoteWith("0xa407143a");
    const ctx = weekendCtx();
    const result = await fetchMeta(config, ctx, "chfm-mento");
    expect(result.redemption).toMatchObject({
      capacityUsd: mode === 0 ? 1999.999998 : 0, routeStatus: mode === 0 ? "open" : "paused",
      capacityKind: mode === 0 ? "documented-bound" : "live-direct-bounded",
      settlementDelaySec: mode === 0 ? fxWeekendReopen - fxWeekendBlock.timestamp : 0,
      blockNumber: fxWeekendBlock.number, sourceTimestamp: fxWeekendBlock.timestamp,
    });
    const reads = vi.mocked(fetchOnchainMulticall3).mock.calls.map(([input]) => input);
    expect(reads.every((input) => input.ctx?.observedBlock?.number === fxWeekendBlock.number)).toBe(true);
    expect(reads.flatMap((input) => input.calls).filter((call) => call.label === "rate")).toEqual(
      Array(2).fill({ label: "rate", contract: diagnosticOracle, data: `${toFunctionSelector("getRate(address)")}${BROKER_FEED.slice(2).toLowerCase().padStart(64, "0")}` }),
    );
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });

  it("enrolls every non-USD FPMM redemption in the FX calendar independently of price lanes", () => {
    const fpmm = TRACKED_SOURCE_COINS.filter(({ liveReservesConfig }) => liveReservesConfig?.adapter === "mento"
      && (liveReservesConfig.params as { redemption?: { kind?: string } } | undefined)?.redemption?.kind === "fpmm-pools");
    expect(fpmm.map(({ id }) => id)).toEqual(expect.arrayContaining(["ceur-celo", "cusd-celo"]));
    for (const coin of fpmm) expect([coin.id, mentoFpmmIds.has(coin.id)]).toEqual([coin.id, (coin.flags.pegCurrency ?? "USD") !== "USD"]);
  });

  it("defers a cEUR weekend FX closure to the scheduled reopen instead of dropping redemption", async () => {
    setup({ rate: diagnosticRate(0, false, 2n, 1n), inputLimits: limits(18, 600n * 10n ** 15n) });
    failUnitQuoteWith("0xa407143a");
    const result = await fetchMeta(config, weekendCtx(), "ceur-celo");
    expect(result.redemption).toMatchObject({
      routeStatus: "open", capacityKind: "documented-bound", settlementDelaySec: fxWeekendReopen - fxWeekendBlock.timestamp,
    });
  });

  it.each([null, diagnosticRate(0, true), diagnosticRate(0, false, 0n)])("withholds a scheduled bound when the diagnostic is missing or contradictory (%s)", async (rate) => {
    setup({ rate });
    failUnitQuoteWith("0xa407143a");
    await expect(fetchMeta(config, weekendCtx(), "chfm-mento")).rejects.toThrow();
  });

  it("rejects a zero input reserve even when its balance matches", async () => {
    setup({
      inputBalance: uint(0n),
      reserves: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [0n, 1_000_000_000n, 1n]),
    });
    await expect(fetchMeta(config)).rejects.toThrow("empty input reserve");
  });
  it("rejects duplicate pools before any RPC", async () => {
    setup();
    await expect(fetchMeta({ ...config, pools: [pools[0], pools[0]] } as typeof config)).rejects.toThrow("duplicate");
    expect(pinnedBlockPlan).not.toHaveBeenCalled();
  });
  it.each([["above the output reserve", [1_000_000_000n]], ["that fails on the final read", [999_999_999n, null]]])("rejects a quote %s", async (_case, quotes) => {
    setup();
    for (const quote of quotes) vi.mocked(fetchOnchainUint256).mockResolvedValueOnce(quote);
    await expect(fetchMeta(config)).rejects.toThrow("quote");
  });
  it("retains a successful zero executable quote rather than treating it as unreadable", async () => {
    setup();
    vi.mocked(fetchOnchainUint256).mockResolvedValue(0n);
    const result = await fetchMeta(config);
    expect(result.redemption).toMatchObject({
      capacityUsd: 0, routeStatus: "open", blockNumber: observedBlock.number, sourceTimestamp: observedBlock.timestamp,
    });
  });
  it.each([0n, 1n])("retains verified zero strict output inventory (%s) only with complete guards", async (inventory) => {
    setup({}, inventory);
    const result = await fetchMeta(config);
    expect(result.redemption?.capacityUsd).toBe(0);
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });
  it.each([
    { unitQuote: null },
    { unitQuote: uint(0n) },
    { inputDecimals: uint(6n) },
    { inputLimits: limits(6) },
    { lp: null },
    { token1: address(self) },
  ] as const)("does not turn zero inventory with incomplete guards into observed zero (%s)", async (change) => {
    setup(change, 0n);
    await expect(fetchMeta(config)).rejects.toThrow();
  });
  it("rejects a rounded-to-zero input rather than claiming a measured zero", async () => {
    setup({ unitQuote: uint(10n ** 70n) });
    await expect(fetchMeta(config)).rejects.toThrow("quote");
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });
  it.each(["duplicate", "unknown", "missing"] as const)("rejects %s labeled results instead of trusting a partial pool", async (shape) => {
    setup();
    const implementation = vi.mocked(fetchOnchainMulticall3).getMockImplementation()!;
    vi.mocked(fetchOnchainMulticall3).mockImplementation(async (options) => {
      const rows = (await implementation(options))!;
      if (shape === "missing") return rows.slice(1);
      return rows.map((row, index) => index === 0
        ? { ...row, label: shape === "duplicate" ? rows[1].label : "unknown" }
        : row);
    });
    await expect(fetchMeta(config)).rejects.toThrow();
  });
});

describe("Mento Liquity branch guards", () => {
  function setupLiquity(shutdown: string | null = uint(0n), debt: bigint | null = 500n * 10n ** 18n, fee: number | null = 50) {
    setupPlan();
    vi.mocked(fetchOnchainUint256).mockResolvedValue(debt);
    vi.mocked(fetchOnchainRawCall).mockResolvedValue(shutdown);
    vi.mocked(fetchErc20TotalSupply).mockResolvedValue(1000n * 10n ** 18n);
    vi.mocked(fetchOnchainRateBps).mockResolvedValue(fee);
    setupGate(redeemability(true));
  }
  const redeemability = (open: boolean) => encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }], [1n, 1n, open]);
  function setupGate(gate: `0x${string}`, tradingMode = 0) {
    vi.mocked(fetchOnchainMulticall3).mockImplementation(async ({ calls }) => calls.map(({ label }) => label === "redeemability"
      ? { label, success: gate.length > 10, returnData: gate }
      : { label, success: true, returnData: label === "rate" ? diagnosticRate(tradingMode) : address(diagnosticOracle) }));
  }
  const gbpmAt = (date: string) => fetchMeta(liquity, weekendCtx({ ...fxWeekendBlock, timestamp: Date.parse(date) / 1_000 }), "gbpm-mento");
  it.each([
    ["2026-12-18T21:00:00Z", 50 * 3_600], ["2026-12-25T12:00:00Z", 59 * 3_600],
  ])("dates GBPm capacity to the FX reopening at %s", async (date, settlementDelaySec) => {
    setupLiquity();
    setupGate("0xa407143a");
    expect((await gbpmAt(date)).redemption).toMatchObject({
      capacityRatioOfSupply: 0.5, capacityKind: "documented-bound", routeStatus: "open", settlementDelaySec,
    });
    setupGate("0xa407143a", 1);
    expect((await gbpmAt(date)).redemption).toMatchObject({ capacityRatioOfSupply: 0, routeStatus: "degraded", settlementDelaySec: 0 });
  });
  it("rejects an unscheduled closure or unreadable gate and zeroes a branch that cannot redeem", async () => {
    setupLiquity();
    setupGate("0xa407143a");
    await expect(gbpmAt("2026-12-18T20:59:00Z")).rejects.toBeInstanceOf(MentoFxMarketClosedError);
    setupGate("0x4ac30c22");
    await expect(gbpmAt("2026-12-18T21:00:00Z")).rejects.toThrow("redemption gate");
    setupGate(redeemability(false));
    expect((await gbpmAt("2026-12-18T12:00:00Z")).redemption).toMatchObject({ capacityRatioOfSupply: 0, routeStatus: "degraded" });
  });
  it("binds debt, guard, supply and fee to the source block and clock", async () => {
    setupLiquity();
    const result = await fetchMeta(liquity);
    expect(result.redemption).toMatchObject({
      capacityRatioOfSupply: 0.5, feeBps: 50, routeStatus: "open",
      blockNumber: observedBlock.number, sourceTimestamp: observedBlock.timestamp,
    });
    expect(pinnedBlockPlan).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchOnchainUint256).mock.calls[0][0].ctx?.observedBlock).toEqual(observedBlock);
    expect(vi.mocked(fetchOnchainRawCall).mock.calls[0][0].ctx?.observedBlock).toEqual(observedBlock);
    expect(vi.mocked(fetchErc20TotalSupply).mock.calls[0][3]?.observedBlock).toEqual(observedBlock);
    expect(vi.mocked(fetchOnchainRateBps).mock.calls[0][3]?.observedBlock).toEqual(observedBlock);
  });
  it.each([null, "0x", "0x00", `${uint(0n)}00`, `0x${"g".repeat(64)}`])(
    "withholds positive debt when the shutdown guard is unreadable or malformed (%s)", async (shutdown) => {
      setupLiquity(shutdown);
      await expect(fetchMeta(liquity)).rejects.toThrow();
    },
  );
  it("withholds telemetry on a failed shutdown guard transport", async () => {
    setupLiquity();
    vi.mocked(fetchOnchainRawCall).mockRejectedValue(new Error("RPC guard failure"));
    await expect(fetchMeta(liquity)).rejects.toThrow();
  });
  it("keeps measured shutdown adverse and bounds its executable capacity to zero", async () => {
    setupLiquity(uint(BigInt(observedBlock.timestamp)));
    const result = await fetchMeta(liquity);
    expect(result.redemption).toMatchObject({
      capacityRatioOfSupply: 0, routeStatus: "degraded", routeStatusSource: "onchain",
      blockNumber: observedBlock.number, sourceTimestamp: observedBlock.timestamp,
    });
  });
  it("preserves a measured zero debt only with a readable open guard", async () => {
    setupLiquity(uint(0n), 0n);
    const result = await fetchMeta(liquity);
    expect(result.redemption).toMatchObject({ capacityRatioOfSupply: 0, routeStatus: "open" });
    vi.mocked(fetchOnchainRawCall).mockResolvedValue(null);
    await expect(fetchMeta(liquity)).rejects.toThrow();
  });
  it("retains independently proven capacity without assigning a missing fee zero cost", async () => {
    setupLiquity(uint(0n), 500n * 10n ** 18n, null);
    const result = await fetchMeta(liquity);
    expect(result.redemption?.capacityRatioOfSupply).toBe(0.5);
    expect(result.redemption?.feeBps).toBeUndefined();
  });
  it.each([null, 0n])("rejects unavailable/nonpositive supply (%s), not measured zero capacity", async (supply) => {
    setupLiquity();
    vi.mocked(fetchErc20TotalSupply).mockResolvedValue(supply);
    await expect(fetchMeta(liquity)).rejects.toThrow();
  });
});

describe("Mento Broker anchored inventory", () => {
  const broker: Extract<RedemptionParams, { kind: "broker-pool" }> = {
    kind: "broker-pool",
    pools: [{ selfTokenAddress: self, counterAsset: { address: pools[0].counterAsset.address } }],
  };
  const exchangeId = `0x${"11".repeat(32)}` as const;
  const fetchBroker = () => fetchMeta(broker);
  function poolExchange(capacity: bigint) {
    return encodeAbiParameters(MENTO_POOL_EXCHANGE_ABI_PARAMETERS, [{
      asset0: self as `0x${string}`, asset1: pools[0].counterAsset.address as `0x${string}`,
      pricingModule: BROKER_PRICING_MODULE, bucket0: 100n * 10n ** 18n, bucket1: capacity, lastBucketUpdate: BigInt(observedBlock.timestamp),
      config: {
        spread: 5n * 10n ** 20n, referenceRateFeedID: BROKER_FEED,
        referenceRateResetFrequency: 360n, minimumReports: 1n, stablePoolResetSize: 100n * 10n ** 18n,
      },
    }]);
  }
  function setupBroker(
    capacity: bigint | null,
    change: Partial<Record<string, `0x${string}` | null>> = {},
    block = observedBlock,
  ) {
    setupPlan();
    const guards = brokerGuardFixture(exchangeId, self, pools[0].counterAsset.address, Number((capacity ?? 0n) / 10n ** 18n) || 100, block.timestamp);
    vi.mocked(fetchOnchainMulticall3).mockImplementation(async ({ calls }) => Promise.all(calls.map(async ({ label, contract, data }) => {
      const raw = data.startsWith(MENTO_GET_POOL_EXCHANGE_SELECTOR)
        ? capacity == null ? null : poolExchange(capacity)
        : label in change ? change[label] : await brokerFixtureResponse(guards, contract, data);
      return { label, success: raw != null, returnData: raw ?? "0x" };
    })));
    vi.mocked(fetchOnchainUint256).mockImplementation(async ({ contract, data }) => {
      const raw = await brokerFixtureResponse(guards, contract, data);
      return raw == null ? null : BigInt(raw);
    });
    vi.mocked(fetchOnchainRawCall).mockImplementation(async ({ data }) =>
      data === MENTO_GET_EXCHANGE_IDS_SELECTOR
        ? encodeAbiParameters([{ type: "bytes32[]" }], [[exchangeId]])
        : null,
    );
  }
  it.each([0n, 100n * 10n ** 18n])("uses guarded quotes instead of virtual inventory (%s) at one pin", async (capacity) => {
    setupBroker(capacity);
    const result = await fetchBroker();
    expect(result.redemption).toMatchObject({
      capacityUsd: 100, feeBps: 5, routeStatus: "open",
      blockNumber: observedBlock.number, sourceTimestamp: observedBlock.timestamp,
    });
    expect(pinnedBlockPlan).toHaveBeenCalledTimes(1);
    for (const [options] of vi.mocked(fetchOnchainRawCall).mock.calls) {
      expect(options.ctx?.observedBlock).toEqual(observedBlock);
    }
    for (const [options] of vi.mocked(fetchOnchainMulticall3).mock.calls) expect(options.ctx?.observedBlock).toEqual(observedBlock);
    for (const [options] of vi.mocked(fetchOnchainUint256).mock.calls) expect(options.ctx?.observedBlock).toEqual(observedBlock);
  });
  it("does not equate an unreadable matching pool with observed zero", async () => {
    setupBroker(null);
    await expect(fetchBroker()).rejects.toThrow(/no matching BiPoolManager exchange.*decoded 0\/1 rows/);
    vi.mocked(fetchOnchainMulticall3).mockResolvedValueOnce(null);
    await expect(fetchBroker()).rejects.toThrow("BiPoolManager exchange discovery multicall failed");
  });

  it("reads the deployed Celo Broker reserve getter and withholds an unreadable reserve", async () => {
    setupBroker(100n * 10n ** 18n, { reserve: null });
    await expect(fetchBroker())
      .rejects.toThrow("observation failed: reserve");
    const reserveCall = vi.mocked(fetchOnchainMulticall3).mock.calls.flatMap(([options]) => options.calls).find(({ label }) => label === "reserve");
    expect(reserveCall?.data).toBe(toFunctionSelector("reserve()"));
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });

  it("retains measured breaker closure despite positive virtual buckets", async () => {
    setupBroker(100n * 10n ** 18n, { mode: uint(1n) });
    const result = await fetchBroker();
    expect(result.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "degraded", routeStatusSource: "onchain" });
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });

  it.each([{ oracleTime: null }, { oracleTime: "0x01" }, { inputConfig: null }] as const)("withholds incomplete Broker guards %s", async (change) => {
    setupBroker(100n * 10n ** 18n, change);
    await expect(fetchBroker()).rejects.toThrow();
  });

  it("withholds an unsuccessful execution quote instead of using buckets", async () => {
    setupBroker(100n * 10n ** 18n);
    vi.mocked(fetchOnchainUint256).mockResolvedValue(null);
    await expect(fetchBroker()).rejects.toThrow();
  });

  const measuredOutputConfig = encodeAbiParameters(
    [{ type: "uint32" }, { type: "uint32" }, { type: "int48" }, { type: "int48" }, { type: "int48" }, { type: "uint8" }],
    [0, 0, 0, 0, 50, 4],
  );
  it("defers a reviewed Broker FX closure to the scheduled reopen with measured output headroom", async () => {
    setupBroker(100n * 10n ** 18n, {
      oracleTime: uint(BigInt(fxWeekendBlock.timestamp - 7_200)),
      outputConfig: measuredOutputConfig,
    }, fxWeekendBlock);
    const result = await fetchMeta(broker, weekendCtx());
    expect(result.redemption).toMatchObject({
      capacityUsd: 50, routeStatus: "open",
      settlementDelaySec: fxWeekendReopen - fxWeekendBlock.timestamp,
      blockNumber: fxWeekendBlock.number, sourceTimestamp: fxWeekendBlock.timestamp,
    });
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });

  it("keeps an unexecutable Broker rate outside the reviewed closure impaired", async () => {
    setupBroker(100n * 10n ** 18n, { oracleTime: uint(BigInt(observedBlock.timestamp - 7_200)), outputConfig: measuredOutputConfig });
    const result = await fetchBroker();
    expect(result.redemption).toMatchObject({
      capacityUsd: 0, routeStatus: "degraded", routeStatusReason: "Broker reference rate is not executable",
    });
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });

  it("retains a successful zero quote separately from guard closure", async () => {
    setupBroker(100n * 10n ** 18n);
    vi.mocked(fetchOnchainUint256).mockResolvedValue(0n);
    const result = await fetchBroker();
    expect(result.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "open" });
    expect(vi.mocked(fetchOnchainUint256).mock.calls[0][0].data).not.toMatch(/0{64}$/);
  });

  it.each([0n, 40n * 10n ** 6n])("bounds collateral output by spendable inventory %s", async (inventory) => {
    setupBroker(100n * 10n ** 18n, { outputStable: uint(0n), outputCollateral: uint(1n), inventory: uint(inventory) });
    const result = await fetchBroker();
    expect(result.redemption).toMatchObject({ capacityUsd: Number(inventory) / 1e6, routeStatus: inventory === 0n ? "degraded" : "open" });
  });

  it("bounds both directional trading limits without discarding valid partial capacity", async () => {
    setupBroker(100n * 10n ** 18n, {
      inputState: encodeAbiParameters([{ type: "uint32" }, { type: "uint32" }, { type: "int48" }, { type: "int48" }, { type: "int48" }], [0, 0, 0, 0, 70]),
      outputConfig: encodeAbiParameters([{ type: "uint32" }, { type: "uint32" }, { type: "int48" }, { type: "int48" }, { type: "int48" }, { type: "uint8" }], [0, 0, 0, 0, 20, 4]),
    });
    const result = await fetchBroker();
    expect(result.redemption).toMatchObject({ capacityUsd: 20, routeStatus: "open" });
  });

  it.each([0, 1])("resets rolling headroom only strictly after its pinned expiry (%s)", async (elapsed) => {
    setupBroker(100n * 10n ** 18n, {
      inputConfig: encodeAbiParameters([{ type: "uint32" }, { type: "uint32" }, { type: "int48" }, { type: "int48" }, { type: "int48" }, { type: "uint8" }], [60, 0, 100, 0, 0, 1]),
      inputState: encodeAbiParameters([{ type: "uint32" }, { type: "uint32" }, { type: "int48" }, { type: "int48" }, { type: "int48" }], [observedBlock.timestamp - 60 - elapsed, 0, 100, 0, 0]),
    });
    const result = await fetchBroker();
    expect(result.redemption).toMatchObject({ capacityUsd: elapsed ? 100 : 0, routeStatus: elapsed ? "open" : "degraded" });
  });
  it("withholds a partial configured output scope instead of publishing its readable subset", async () => {
    setupBroker(100n * 10n ** 18n);
    const partial = { ...broker, pools: [
      ...broker.pools,
      { selfTokenAddress: self, counterAsset: { address: pools[1].counterAsset.address } },
    ] };
    await expect(fetchMeta(partial)).rejects.toThrow();
  });
  it("rechecks executable guards even when inventory is cached and carries each changed block", async () => {
    setupBroker(100n * 10n ** 18n);
    const ctx = weekendCtx(observedBlock);
    const signal = new AbortController().signal;
    const first = await fetchMeta(broker, ctx, source.id, signal);
    setupBroker(200n * 10n ** 18n);
    const same = await fetchMeta(broker, ctx, source.id, signal);
    const nextBlock = { ...observedBlock, number: observedBlock.number + 1, timestamp: observedBlock.timestamp + 1 };
    const next = await fetchMeta(broker, { ...ctx, observedBlock: nextBlock }, source.id, signal);
    expect(first.redemption?.capacityUsd).toBe(100);
    expect(same.redemption?.capacityUsd).toBe(200);
    expect(next.redemption).toMatchObject({ capacityUsd: 200, blockNumber: nextBlock.number, sourceTimestamp: nextBlock.timestamp });
  });
  it.each([broker, liquity, config])("withholds every branch when its source anchor fails (%s)", async (params) => {
    setupBroker(100n * 10n ** 18n);
    vi.mocked(pinnedBlockPlan).mockRejectedValue(new Error("missing numbered header"));
    await expect(fetchMeta(params)).rejects.toThrow();
    expect(fetchOnchainRawCall).not.toHaveBeenCalled();
    expect(fetchOnchainMulticall3).not.toHaveBeenCalled();
    expect(fetchOnchainUint256).not.toHaveBeenCalled();
  });
});
