import { describe, expect, it, vi } from "vitest";

const logWorkerEventMock = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/structured-log", () => ({ logWorkerEvent: logWorkerEventMock }));

import type { DexApiPool } from "../../../lib/dex-api-types";
import { buildPriceValidationContext, getFreshReferencePriceForContext, type PriceValidationReferences } from "../../../lib/price-validation";
import { getTokenReferenceUsdPrice } from "../../../lib/dex-api-token-pricing";
import { computeUniswapV4PoolId, UNISWAP_V4_HOOK_FREE_ADDRESS } from "../uniswap-v4";
import {
  buildAeroPricingProbeTargets, buildNativeDexExecutionTarget, buildMeasuredPoolDirectionKey,
  buildPancakeMeasuredExecutionTargets, buildSlipstreamMeasuredExecutionTarget, buildSlipstreamMeasuredExecutionTargets,
  buildUniV3MeasuredExecutionTarget, buildUniswapV4MeasuredExecutionTarget, parseUniV3FeePips,
  type SlipstreamExecutionCandidate, type UniV3ExecutionCandidate,
} from "../inventory";

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const POOL = "0x3333333333333333333333333333333333333333";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const BASE_USDBC = "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca";

function addressMap(entries: Array<[string, string]>, chain = "ethereum") {
  return new Map(entries.map(([address, stablecoinId]) => [`${chain}:${address}`, stablecoinId]));
}

const usd = { address: USDC, symbol: "USDC", decimals: 6 };
const tether = { address: USDT, symbol: "USDT", decimals: 6 };
const ethIds = () => addressMap([[USDC, "usdc-circle"], [USDT, "usdt-tether"]]);
const baseIds = () => addressMap([[BASE_USDC, "usdc-circle"], [BASE_USDBC, "usdbc-bridged"]], "base");
const basePair = [{ ...usd, address: BASE_USDC }, { address: BASE_USDBC, symbol: "USDbC", decimals: 6 }] as const;
const clock = 1_752_560_000;
function directPool(source: "pancakeswap" | "aerodrome-slipstream", tokens: DexApiPool["tokens"] = [usd, tether]): DexApiPool {
  const cake = source === "pancakeswap";
  return {
    source, chain: "ethereum", poolAddress: POOL, poolType: cake ? "pancakeswap-v3" : "aerodrome-slipstream-1bp", tokens, price: .98, tvlUsd: 4e6, volume24hUsd: 1e5, feeRate: cake ? .0001 : .00005, balances: [2e6, 2e6],
  };
}
const sugar = (prices?: number[], price = .98) => ({
  ...directPool("aerodrome-slipstream", basePair.map((token,i) => prices ? { ...token, priceUsd: prices[i] } : token)),
  chain: "base", tickSpacing: 50, price,
});
const baseMarks = (a: number, b: number) => new Map([["usdc-circle", a], ["usdbc-bridged", b]]);
const v3Pool = (token0Price: number, token1Price: number): UniV3ExecutionCandidate => ({
  chain: "ethereum", poolAddress: POOL, feePips: 100, tvlUsd: 4e6, token0Price, token1Price, tokens: [usd, tether],
});

const uniV3Target = (candidate: UniV3ExecutionCandidate, usdcPrice: number, usdtPrice: number) => buildUniV3MeasuredExecutionTarget({
  stablecoinId: "usdc-circle", candidate,
  stablecoinPriceById: new Map([["usdc-circle", usdcPrice], ["usdt-tether", usdtPrice]]),
  chainAddressToId: ethIds(), retainedTvlUsd: 3e6, capturedAt: clock,
});

const slipstreamTargets = (pool: DexApiPool, a: number, b: number) => buildSlipstreamMeasuredExecutionTargets({
  pools: [pool], chainAddressToId: baseIds(), symbolToChainScopedIds: new Map(), stablecoinPriceById: baseMarks(a, b), capturedAt: clock,
});

describe("measured execution target inventory", () => {
  it("keeps native physical-pool direction keys case-correct", () => {
    const key = (pool: string, id = "usdc-circle") => buildMeasuredPoolDirectionKey(id, pool);
    expect(key("Solana:AbCd", " USDC-CIRCLE ")).toBe("usdc-circle|solana:AbCd");
    expect(key("solana:AbCd")).not.toBe(key("solana:abcd"));
    expect(key("ethereum:0xABCD")).toBe("usdc-circle|ethereum:0xabcd");
    expect(key("sui:0xAB")).toBe(key("sui:0xab"));
  });

  it("builds a native-only direction with exact Base58 case and excludes unsupported profiles", () => {
    const input = { chain: "solana" as const, profileId: "orca-whirlpool-exact-v1" as const, poolAddress: "AbCd".repeat(8), stablecoinId: "usdc-circle", tokenMintIn: "A".repeat(32), tokenMintOut: "B".repeat(32) };
    const native = buildNativeDexExecutionTarget(input);
    expect(native.targetId).toContain(input.poolAddress);
    expect(native).not.toHaveProperty("blockNumber");
    expect(native).not.toHaveProperty("executionEndpoint");
    expect(buildNativeDexExecutionTarget({ ...input, poolAddress: input.poolAddress.toLowerCase() }).targetId).not.toBe(native.targetId);
    expect(() => buildNativeDexExecutionTarget({ ...input, tokenMintOut: input.tokenMintIn })).toThrow();
    expect(() => buildNativeDexExecutionTarget(Object.assign({}, input, { profileId: "cetus-clmm-exact-v1" }))).toThrow();
  });

  it("parses exactly one Uniswap v3 percent fee and rejects ambiguous metadata", () => {
    expect(parseUniV3FeePips("Uniswap V3 0.01%")).toBe(100);
    for (const value of ["fees 0.01% and 0.05%", "Uniswap V3 1.2.3%", "Uniswap V3 .01%", "Uniswap V3"])
      expect(parseUniV3FeePips(value)).toBeNull();
  });

  it.each(["pancake", "univ3", "slipstream", "v4"] as const)(
    "admits fresh per-peg FX and withholds stale/future/unproven input fallback for %s",
    (family) => {
      const capturedAt = 1_792_000_000;
      const eurc = "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c";
      const chain = family === "slipstream" ? "base" : "ethereum";
      const tokens: UniV3ExecutionCandidate["tokens"] = [{ address: eurc, symbol: "EURC", decimals: 6 }, usd];
      const common = {
        stablecoinId: "eurc-circle", capturedAt, retainedTvlUsd: 4_000_000, stablecoinPriceById: new Map([["usdc-circle", 1]]),
        chainAddressToId: addressMap([[eurc, "eurc-circle"], [USDC, "usdc-circle"]], chain),
        symbolToChainScopedIds: new Map<string, Map<string, string[]>>(),
      };
      const candidate = {
        chain, poolAddress: POOL, feePips: 100, tickSpacing: 50, tvlUsd: 4_000_000, token0Price: 1 / 1.08, token1Price: 1.08, tokens, ...(family === "univ3" ? { carriedFromSnapshot: true as const } : {}),
      };
      const fresh: PriceValidationReferences = {
        rates: { peggedEUR: 1.08 }, type: "stale", updatedAt: capturedAt - 86_400, typeByPeg: { peggedEUR: "fresh" }, updatedAtByPeg: { peggedEUR: capturedAt - 60 },
        sourceModeByPeg: { peggedEUR: "live" }, sourceCadenceByPeg: { peggedEUR: "intraday" },
      };
      function build(validationReferences: PriceValidationReferences, stablecoinId = common.stablecoinId) {
        const input = { ...common, stablecoinId, candidate, validationReferences };
        if (family === "univ3") return buildUniV3MeasuredExecutionTarget(input);
        if (family === "slipstream") return buildSlipstreamMeasuredExecutionTarget(input);
        if (family === "v4") {
          const poolId = computeUniswapV4PoolId({
            currency0: eurc, currency1: USDC, feePips: 100, tickSpacing: 50, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
          });
          return buildUniswapV4MeasuredExecutionTarget({
            ...input, identityMatch: "exact-pool-id",
            candidate: { ...candidate, poolId, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS, activeLiquidity: "1000000" },
          });
        }
        const pool = { ...directPool("pancakeswap", [...tokens]), price: 1.08 };
        return buildPancakeMeasuredExecutionTargets({ ...input, pools: [pool] })
          .get(`${stablecoinId}|ethereum:${POOL}`) ?? null;
      }
      expect(build(fresh)).toMatchObject({
        tokenIn: { referencePriceUsd: 1.08 }, tokenOut: { referencePriceUsd: 1 }, retainedPoolPriceUsd: 1.08, capturedAt,
      });
      const invalidReferences: Partial<PriceValidationReferences>[] = [
        { typeByPeg: { peggedEUR: "stale" } },
        { updatedAtByPeg: { peggedEUR: capturedAt + 1 } },
        { updatedAtByPeg: { peggedEUR: capturedAt - 8 * 3600 } },
        { updatedAtByPeg: {} },
      ];
      for (const override of invalidReferences) {
        expect(build({ ...fresh, ...override })).toBeNull();
      }
      const stale = { ...fresh, typeByPeg: { peggedEUR: "stale" as const } };
      // The tracked EURC counter-asset needs its own admitted reference in every
      // family: the pool-implied fallback is only for untracked counters, so an
      // unavailable FX reference leaves the direction unresolved.
      expect(build(fresh, "usdc-circle")?.tokenOut.referencePriceUsd).toBe(1.08);
      expect(build(stale, "usdc-circle")).toBeNull();
      expect(getTokenReferenceUsdPrice(tokens[0], chain, common.chainAddressToId, common.symbolToChainScopedIds, stale)).toBe(1.08);
    },
  );

  it.each([null, -120, 0, 60] as const)("requires an in-closure market mark in both EURC/USDC directions (%s)", (quoteOffset) => {
    const closureStart = Date.parse("2026-11-13T22:00:00Z") / 1000;
    const capturedAt = closureStart + 120;
    const fridayFixing = Date.parse("2026-11-13T15:00:00Z") / 1000;
    const eurc = "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c";
    const candidate: UniV3ExecutionCandidate = {
      chain: "ethereum", poolAddress: POOL, feePips: 500, tvlUsd: 4_000_000, token0Price: 1 / 1.13, token1Price: 1.13,
      tokens: [{ address: eurc, symbol: "EURC", decimals: 6 }, { address: USDC, symbol: "USDC", decimals: 6 }],
    };
    const validationReferences: PriceValidationReferences = {
      type: "fresh", rates: { peggedEUR: 1.10 }, updatedAt: fridayFixing, typeByPeg: { peggedEUR: "fresh" }, updatedAtByPeg: { peggedEUR: fridayFixing }, sourceModeByPeg: { peggedEUR: "live" },
      sourceCadenceByPeg: { peggedEUR: "business-daily" }, sourceDateByPeg: { peggedEUR: "2026-11-13" },
    };
    expect(getFreshReferencePriceForContext(buildPriceValidationContext({ stablecoinId: "eurc-circle" }), validationReferences, capturedAt)).toBe(1.10);
    const prices: [string, number][] = [["usdc-circle", 1]];
    if (quoteOffset != null) prices.push(["eurc-circle", 1.13]);
    const stablecoinPriceById = Object.assign(new Map(prices), {
      closureValuationRejectedAssetIds: new Set<string>(),
      marketMarks: new Map(quoteOffset == null ? [] : [["eurc-circle", {
        priceUsd: 1.13, source: "kraken+coinbase", observedAtSec: closureStart + quoteOffset, observedAtMode: "upstream" as const,
      }]]),
    });
    const build = (stablecoinId: string) => buildUniV3MeasuredExecutionTarget({
      candidate, capturedAt, stablecoinId, stablecoinPriceById, validationReferences, retainedTvlUsd: candidate.tvlUsd, chainAddressToId: addressMap([[eurc, "eurc-circle"], [USDC, "usdc-circle"]]),
    });
    logWorkerEventMock.mockClear();
    if (quoteOffset == null || quoteOffset < 0) {
      expect([build("eurc-circle"), build("usdc-circle")]).toEqual([null, null]);
      expect(stablecoinPriceById.closureValuationRejectedAssetIds).toEqual(new Set(["eurc-circle"]));
      expect(logWorkerEventMock).toHaveBeenCalledWith(expect.objectContaining({
        event: "dex_measured_valuation_unavailable",
        metadata: expect.objectContaining({ reason: "reference-market-closed-without-current-token-mark" }),
      }));
    } else {
      const mark = { stablecoinId: "eurc-circle", ...stablecoinPriceById.marketMarks.get("eurc-circle")! };
      expect(build("eurc-circle")?.tokenIn).toMatchObject({ referencePriceUsd: 1.13, marketMark: mark });
      expect(build("usdc-circle")?.tokenOut).toMatchObject({ referencePriceUsd: 1.13, marketMark: mark });
      expect(stablecoinPriceById.closureValuationRejectedAssetIds.size).toBe(0);
    }
  });

  it("builds a Base Slipstream shadow target with tick-spacing identity", () => {
    const candidate: SlipstreamExecutionCandidate = {
      chain: "base", poolAddress: POOL, tickSpacing: 50, tvlUsd: 4e6, token0Price: 1, token1Price: 1, tokens: [...basePair],
    };
    const target = buildSlipstreamMeasuredExecutionTarget({
      stablecoinId: "usdc-circle", candidate, stablecoinPriceById: baseMarks(1,1), chainAddressToId: baseIds(), retainedTvlUsd: 3e6, capturedAt: clock,
    });

    expect(target).toMatchObject({
      adapterProfileId: "aerodrome-slipstream-quoter-v2", protocol: "aerodrome-slipstream", chain: "base",
      poolId: `base:${POOL}`, tickSpacing: 50,
    });
    expect(target?.targetId).toContain("|na|50");
  });

  it("builds only registered Aero sells independently of spot", () => {
    const factoryAddress = "0xf4fd2e6c5b60c5b365cd1b96dd6245e6d60414c2";
    const pool: DexApiPool = { ...directPool("pancakeswap"), source: "aero-slipstream", factoryAddress, tickSpacing: 32767, tvlUsd: 5e4, price: 5, ratioObservedAtSec: 99 };
    const [a, b] = pool.tokens;
    const marks = new Map([["usdc-circle", .8], ["usdt-tether", 1]]);
    const build = (patch: Partial<DexApiPool> = {}) => [...buildAeroPricingProbeTargets({
      pools: [{ ...pool, ...patch }], primaryPriceById: marks, stablecoinPriceById: marks, nowSec: 100,
      chainAddressToId: ethIds(),
    }).values()];
    const [target] = build();
    expect(build()).toMatchObject([{ capturedAt: 99, pricingFactoryAddress: factoryAddress, tokenIn: { referencePriceUsd: .8 }, tokenOut: { referencePriceUsd: 1 } }]);
    for (const v of [target.tokenIn.marketMark, target.hookAddress, target.feePips, target.carriedFromSnapshot]) expect(v).toBeUndefined();
    for (const patch of [{ factoryAddress: POOL }, { tickSpacing: 32768 }, { tickSpacing: 0 }, { tickSpacing: 1.5 },
      { tokens: [b, a] }, { tokens: [a, a] }, { tokens: [{ ...a, decimals: 18 }, b] }, { tvlUsd: 49999 },
      { tvlUsd: Infinity }, { poolAddress: "0x" + "0".repeat(40) }, { ratioObservedAtSec: 101 }]) expect(build(patch)).toEqual([]);
    marks.clear();
    expect(build()).toEqual([]);
  });

  it("builds Slipstream targets from exact Sugar pool metadata", () => {
    const targets = slipstreamTargets(sugar([.99,1.01]), .99, 1.01);
    expect(targets.size).toBe(2);
    expect(targets.get(`usdc-circle|base:${POOL}`)).toMatchObject({
      adapterProfileId: "aerodrome-slipstream-quoter-v2", poolId: `base:${POOL}`, tickSpacing: 50,
      tokenIn: { address: BASE_USDC, referencePriceUsd: 0.99 }, tokenOut: { address: BASE_USDBC, referencePriceUsd: 1.01 },
    });

    // Direct Sugar pools omit per-token priceUsd; target builder must not require them.
    expect(slipstreamTargets(sugar(), .99, 1.01).size).toBe(2);
  });

  it("uses Sugar spot for Slipstream target coherence instead of token reference ratios", () => {
    const targets = slipstreamTargets(sugar([1,1], 1.1), 1, 1);
    expect(targets.get(`usdc-circle|base:${POOL}`)).toBeUndefined();
    expect(targets.get(`usdbc-bridged|base:${POOL}`)).toMatchObject({
      tokenIn: { address: BASE_USDBC }, tokenOut: { address: BASE_USDC },
    });
  });

  it.each([false, true])("uses independent tracked references for a uniquely joined Uniswap v3 target (carried: %s)", (carried) => {
    const candidate = { ...v3Pool(999, .001), ...(carried ? { carriedFromSnapshot: true as const } : {}) };
    const target = uniV3Target(candidate, 0.99, 1.01);

    expect(target).toMatchObject({
      adapterProfileId: "uniswap-v3-quoter-v2", poolId: `ethereum:${POOL}`, poolTokenAddresses: [USDC, USDT],
      tokenIn: { referencePriceUsd: 0.99, trackedAssetId: "usdc-circle" },
      tokenOut: { referencePriceUsd: 1.01, trackedAssetId: "usdt-tether" }, retainedPoolPriceUsd: 0.99,
    });
    expect(target?.tokenIn.referencePriceUsd).not.toBe(candidate.token0Price);
    expect(target?.tokenOut.referencePriceUsd).not.toBe(candidate.token1Price);
    expect(target?.carriedFromSnapshot).toBe(carried ? true : undefined);
  });

  it("rejects CL targets whose independent output reference is too favorable for the source spot", () => {
    expect(uniV3Target(v3Pool(.95, 1/.95), 1, 1)).toBeNull();
  });

  function wethPool(token0Price: number, token1Price: number): UniV3ExecutionCandidate {
    return {
      ...v3Pool(token0Price, token1Price),
      tokens: [usd, { address: "0x4444444444444444444444444444444444444444", symbol: "WETH", decimals: 18 }],
    };
  }

  function usdcOnlyTarget(candidate: UniV3ExecutionCandidate) {
    return buildUniV3MeasuredExecutionTarget({
      stablecoinId: "usdc-circle", candidate, stablecoinPriceById: new Map([["usdc-circle", 1]]),
      chainAddressToId: addressMap([[USDC, "usdc-circle"]]), retainedTvlUsd: 3_000_000, capturedAt: clock,
    });
  }

  it("repairs an untracked output reference from the candidate spot price", () => {
    // token0Price is USDC per WETH. Reversing swaps both legs and rates.
    const candidate = wethPool(1_862.48, 0.0005369182777454345);

    const forward = usdcOnlyTarget(candidate);
    // inputIndex = 0: implied output reference = inputRef × token0Price.
    expect(forward?.tokenOut.referencePriceUsd).toBeCloseTo(1_862.48, 6);
    expect(forward?.tokenOut.trackedAssetId).toBeUndefined();
    expect(usdcOnlyTarget({ ...candidate, carriedFromSnapshot: true })).toBeNull();

    const reversed = usdcOnlyTarget({
      ...candidate, token0Price: 0.0005369182777454345, token1Price: 1_862.48,
      tokens: [candidate.tokens[1], usd],
    });
    expect(reversed?.tokenOut.referencePriceUsd).toBeCloseTo(1_862.48, 6);
  });

  it("still fails closed when the output has neither a direct reference nor a usable spot", () => {
    const candidate = wethPool(1, 1);
    // Coherent 1:1 spot implies a usable output reference, so the target builds.
    expect(usdcOnlyTarget(candidate)).not.toBeNull();
    // Broken spot values must not manufacture a reference.
    for (const broken of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(usdcOnlyTarget({ ...candidate, token0Price: broken })).toBeNull();
    }
  });

  it("rejects pool-implied references below measured-execution price precision", () => {
    const baseCandidate: UniV3ExecutionCandidate = {
      chain: "ethereum", poolAddress: POOL, feePips: 10_000, tvlUsd: 20_000, token0Price: 2.9386629316549423e-27,
      token1Price: 3.402908008205777e26,
      tokens: [usd, { address: "0x4444444444444444444444444444444444444444", symbol: "ENS", decimals: 18 }],
    };
    const base = {
      stablecoinId: "usdc-circle", stablecoinPriceById: new Map([["usdc-circle", 1]]),
      chainAddressToId: addressMap([[USDC, "usdc-circle"]]), retainedTvlUsd: 20_000, capturedAt: clock,
    };

    expect(buildUniV3MeasuredExecutionTarget({ ...base, candidate: baseCandidate })).toBeNull();
    expect(logWorkerEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "univ3_implied_reference_rejected",
        metadata: expect.objectContaining({
          token0Price: baseCandidate.token0Price, token1Price: baseCandidate.token1Price,
          impliedOutputPrice: baseCandidate.token0Price,
        }),
      }),
    );
    expect(
      buildUniV3MeasuredExecutionTarget({ ...base, candidate: { ...baseCandidate, token0Price: 2.818366306216791e-9 } }),
    ).toBeNull();
  });

  it("builds exact two-token Pancake targets but rejects self-output pools", () => {
    const chainAddressToId = ethIds();
    const common = {
      chainAddressToId, symbolToChainScopedIds: new Map<string, Map<string, string[]>>(),
      stablecoinPriceById: new Map([["usdc-circle", 0.99], ["usdt-tether", 1.01]]),
      capturedAt: clock,
    };
    const pancake = buildPancakeMeasuredExecutionTargets({ pools: [directPool("pancakeswap")], ...common });
    const poolId = `ethereum:${POOL}`;

    expect(pancake.get(buildMeasuredPoolDirectionKey("usdc-circle", poolId))).toMatchObject({
      adapterProfileId: "pancakeswap-v3-quoter-v2", feePips: 100, tokenIn: { referencePriceUsd: 0.99 },
      tokenOut: { referencePriceUsd: 1.01 },
    });
    const selfMap = addressMap([[USDC, "usdc-circle"], [USDT, "usdc-circle"]]);
    expect(buildPancakeMeasuredExecutionTargets({
      pools: [directPool("pancakeswap")], ...common, chainAddressToId: selfMap,
    }).size).toBe(0);
  });

  it("excludes a Pancake direction whose retained spot price is implausibly favorable", () => {
    const idrx = "0x4444444444444444444444444444444444444444";
    const pool = directPool("pancakeswap", [
      { address: USDT, symbol: "USDT", decimals: 18 },
      { address: idrx, symbol: "IDRX", decimals: 18 },
    ]);
    pool.price = 1_250;
    const targets = buildPancakeMeasuredExecutionTargets({
      pools: [pool],
      chainAddressToId: addressMap([[USDT, "usdt-tether"], [idrx, "idrx-idrx"]]),
      symbolToChainScopedIds: new Map(),
      stablecoinPriceById: new Map([["usdt-tether", 1], ["idrx-idrx", 1 / 18_000]]),
      capturedAt: clock,
    });
    const poolId = `ethereum:${POOL}`;

    expect(targets.has(buildMeasuredPoolDirectionKey("idrx-idrx", poolId))).toBe(false);
    expect(targets.has(buildMeasuredPoolDirectionKey("usdt-tether", poolId))).toBe(true);
  });
});
