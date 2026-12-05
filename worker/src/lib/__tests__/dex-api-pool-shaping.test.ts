import { describe, expect, it } from "vitest";
import { DexAmmExecutionModelSchema } from "@shared/types/dex-execution";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import { addSecondaryPoolContribution } from "../../cron/dex-liquidity/pool-contribution";
import { initSourcePoolGraph } from "../../cron/dex-liquidity/pool-helpers";
import type { GtNewPool, SourcePoolGraph } from "../../cron/dex-liquidity/types";
import { convertToGtNewPools, extractPriceObservations, isPreferredDirectApiPool } from "../dex-api-pool-shaping";
import type { DexApiPool, DexApiPoolToken } from "../dex-api-types";
import { aggregateProtocolPrices, computeWeightedMedianPrice } from "../dex-price-estimators";
import {
  buildFxReferenceClosureMarks, derivePoolVolume24hUsd, deriveTokenUsdObservation, getAdmittedDexMarketMark,
  getClosedReferenceDexValuation, getTokenReferenceUsdPrice, isClosureValuationMark, isEligibleDexMarketMarkSource,
} from "../dex-api-token-pricing";

it.each([
  ["coinbase", true], ["coingecko", true], ["curve-onchain", false], ["coingecko-low-volume", false],
  ["defillama-contract", false], ["cg-ticker", false], ["geckoterminal", false], ["cached", false], ["unknown", false],
] as const)("market-mark source eligibility: %s", (s, ok) => expect(isEligibleDexMarketMarkSource(s)).toBe(ok));

function makeDirectPool(overrides: Partial<DexApiPool>): DexApiPool {
  return {
    source: "balancer",
    chain: "ethereum",
    poolAddress: "0xpool",
    poolType: "balancer-stable",
    tokens: [],
    price: 1,
    tvlUsd: 1_000_000,
    volume24hUsd: 100_000,
    feeRate: null,
    balances: null,
    ...overrides,
  };
}

it.each([
  ["missing quote", 99_980, null, null],
  ["unclocked quote", 99_980, null, 0.87],
  ["stale quote", 99_980, 98_199, 0.87],
  ["future quote", 99_980, 100_001, 0.87],
  ["undated ratio", undefined, 99_940, 0.87],
  ["admitted", 99_980, 99_940, 0.87],
] as const)("uses a Raydium ratio as USD evidence only with both admitted clocks (%s)", (mode, ratioObservedAtSec, quoteAt, quotePrice) => {
  const assessedAt = 100_000;
  const pool = makeDirectPool({
    source: "raydium", chain: "solana", poolType: "raydium-clmm",
    tokens: [
      { address: "MintUsdt", symbol: "USDT", decimals: 6 },
      { address: "MintUsdc", symbol: "USDC", decimals: 6 },
    ],
    price: 1 / 0.87, readStartedAtSec: assessedAt, ratioObservedAtSec, balances: [500_000, 570_000],
  });
  const tracked = new Map([["solana:MintUsdt", "usdt-tether"], ["solana:MintUsdc", "usdc-circle"]]);
  const prices = Object.assign(new Map(quotePrice == null ? [] : [["usdc-circle", quotePrice]]), {
    marketMarks: new Map(quoteAt == null || quotePrice == null ? [] : [["usdc-circle", {
      priceUsd: quotePrice, observedAtSec: quoteAt, source: "kraken+coinbase",
    }]]),
  });
  const observations = extractPriceObservations([pool], tracked, new Map(), undefined, prices, assessedAt);
  const shaped = convertToGtNewPools([pool], tracked, new Map(), undefined, prices, undefined, undefined, assessedAt)
    .get("usdt-tether")?.[0];
  const admitted = mode === "admitted";
  const counterpartyPrice = { stablecoinId: "usdc-circle", priceUsd: 0.87, observedAtSec: quoteAt, source: "kraken+coinbase" };
  expect(shaped).toMatchObject({
    tvlUsd: pool.tvlUsd, price: admitted ? expect.closeTo(1) : 0, priceObservedAt: admitted ? quoteAt : null,
    measurement: { tvlMeasured: true, priceMeasured: admitted },
  });
  expect(shaped?.priceCounterparty).toEqual(admitted ? counterpartyPrice : undefined);
  if (admitted) expect(observations.get("usdt-tether")).toEqual([expect.objectContaining({
    price: expect.closeTo(1), observedAt: quoteAt, counterpartyPrice,
  })]);
  else expect(observations.size).toBe(0);
});

describe("Orca balance evidence", () => {
  it.each([false, true])("never labels withheld balances measured (normalization marker %s)", (balancesNormalized) => {
    const pool = makeDirectPool({
      source: "orca", chain: "solana", poolAddress: "PoolCase", poolType: "orca-whirlpool",
      tokens: [
        { address: "MintA", symbol: "USDC", decimals: 6.5, priceUsd: 1 },
        { address: "MintB", symbol: "USDT", decimals: 6, priceUsd: 1 },
      ],
      balances: null, balancesNormalized,
    });
    const shape = (input: DexApiPool) => convertToGtNewPools(
      [input], new Map([["solana:MintA", "usdc-circle"]]), new Map(),
    ).get("usdc-circle")![0]!;
    expect(shape(pool)).toMatchObject({ tvlUsd: 1_000_000, measurement: { balanceMeasured: false } });
    expect(shape(pool).balanceRatio).toBeUndefined();
    expect(shape(pool).balanceDetails).toBeUndefined();
    expect(shape(pool).ammExecutionModel).toBeUndefined();
    const measured = shape({
      ...pool, tokens: pool.tokens.map((token) => ({ ...token, decimals: 6 })),
      balances: [1, 0], balancesNormalized: true,
    });
    expect(measured.measurement?.balanceMeasured).toBe(true);
    expect(measured.balanceRatio).toBe(0);
  });
});

describe("Fluid reserve evidence", () => {
  it("keeps a partial capture unmeasured while preserving ticker evidence and measured zero controls", () => {
    const pool = makeDirectPool({
      source: "fluid", poolType: "fluid-dex", tokenVolumes24h: [10, 20], volume24hUsd: null,
      tokens: [
        { address: "0xusdc", symbol: "USDC", decimals: 6, priceUsd: 1 },
        { address: "0xusdt", symbol: "USDT", decimals: 6, priceUsd: 1 },
      ],
      balances: null,
    });
    const shape = (input: DexApiPool) => convertToGtNewPools(
      [input], new Map([["ethereum:0xusdc", "usdc-circle"]]), new Map(),
    ).get("usdc-circle")![0]!;
    const partial = shape(pool);
    expect(partial).toMatchObject({ tvlUsd: 1_000_000, measurement: { balanceMeasured: false } });
    expect(partial.balanceRatio).toBeUndefined();
    expect(partial.balanceDetails).toBeUndefined();
    const metric = initSourcePoolGraph("usdc-circle", "USDC");
    addSecondaryPoolContribution(new Map([["usdc-circle", metric]]), "usdc-circle", "USDC", partial);
    expect(metric.pools[0]?.extra?.measurement?.balanceMeasured).toBe(false);
    expect(shape({ ...pool, balances: [100, 0], balancesNormalized: true })).toMatchObject({
      balanceRatio: 0, measurement: { balanceMeasured: true },
    });
  });
});

describe("isPreferredDirectApiPool", () => {
  it("accepts Slipstream pools with unmeasured zero volume when TVL is eligible", () => {
    expect(isPreferredDirectApiPool(makeDirectPool({
      source: "aerodrome-slipstream",
      tvlUsd: 150_000_000,
      volume24hUsd: 0,
    }))).toBe(true);

    for (const source of ["aero-slipstream", "aero-basic"] as const) {
      expect(isPreferredDirectApiPool(makeDirectPool({ source, tvlUsd: 150_000_000, volume24hUsd: null }))).toBe(true);
    }
  });

  it("keeps zero-volume non-Slipstream pools out of preferred duplicate suppression", () => {
    expect(isPreferredDirectApiPool(makeDirectPool({
      source: "balancer",
      tvlUsd: 150_000_000,
      volume24hUsd: 0,
    }))).toBe(false);
  });

  it("prefers a zero-volume exact pool with a reviewed executable quote dependency", () => {
    expect(isPreferredDirectApiPool(makeDirectPool({
      source: "balancer",
      volume24hUsd: 0,
      tokens: [{
        address: "0xusp",
        symbol: "USP",
        decimals: 18,
        priceUsd: null,
        priceUsdDependency: { stablecoinId: "usdc-circle", multiplier: 0.9999 },
      }],
    }))).toBe(true);
  });
});

describe("Balancer stableswap execution model", () => {
  const POOL_ADDRESS = "0x00000000000000000000000000000000000000dd";
  const USDC = "0x00000000000000000000000000000000000000c1";
  const WUSDX = "0x00000000000000000000000000000000000000c4";
  const chainAddressToId = new Map([[`ethereum:${USDC}`, "usdc-circle"]]);
  const symbolToChainScopedIds = new Map<string, Map<string, string[]>>();

  function stablePool(overrides: Partial<DexApiPool> = {}): DexApiPool {
    return makeDirectPool({
      poolAddress: POOL_ADDRESS,
      poolType: "balancer-stable",
      feeRate: 0.0001,
      amp: 250,
      tvlUsd: 4_500_000,
      tokens: [
        // Composable stable pools report their own phantom BPT as a token.
        { address: POOL_ADDRESS, symbol: "BPT", decimals: 18, priceUsd: null, weight: null, priceRate: 1.0 },
        { address: USDC, symbol: "USDC", decimals: 6, priceUsd: 1, weight: null, priceRate: 1.0 },
        { address: WUSDX, symbol: "wUSDX", decimals: 18, priceUsd: 1.02, weight: null, priceRate: 1.02 },
      ],
      balances: [2_596_148_429_267_413, 2_500_000, 1_960_784.3],
      balancesNormalized: true,
      ...overrides,
    });
  }

  function modelFor(pool: DexApiPool) {
    const byId = convertToGtNewPools([pool], chainAddressToId, symbolToChainScopedIds);
    return byId.get("usdc-circle")?.[0]?.ammExecutionModel ?? null;
  }

  function retainedPoolFor(pool: DexApiPool) {
    const shaped = convertToGtNewPools([pool], chainAddressToId, symbolToChainScopedIds);
    const candidate = shaped.get("usdc-circle")?.[0];
    expect(candidate, "reviewed candidate must survive direct-API shaping").toBeDefined();
    const metrics = new Map();
    addSecondaryPoolContribution(metrics, "usdc-circle", "USDC", candidate!);
    const retained = metrics.get("usdc-circle")?.pools[0];
    expect(retained, "reviewed candidate must survive retained-pool merge").toBeDefined();
    return retained!;
  }

  function twoTokenPool(overrides: Partial<DexApiPool> = {}): DexApiPool {
    return makeDirectPool({
      poolAddress: POOL_ADDRESS,
      poolType: "balancer-weighted",
      feeRate: 0.001,
      tvlUsd: 4_500_000,
      tokens: [
        { address: USDC, symbol: "USDC", decimals: 6, priceUsd: 1, weight: 0.5 },
        { address: WUSDX, symbol: "wUSDX", decimals: 18, priceUsd: 1.02, weight: 0.5 },
      ],
      balances: [2_500_000, 1_960_784.3],
      balancesNormalized: true,
      ...overrides,
    });
  }

  it("builds a schema-valid rate-scaled model without the phantom BPT", () => {
    const model = modelFor(stablePool());
    expect(model).not.toBeNull();
    expect(DexAmmExecutionModelSchema.parse(model)).toMatchObject({
      source: "balancer",
      invariant: "stableswap",
      trackedTokenIndex: 0,
      feeRate: 0.0001,
      // Contract amp 250 for the 2 real tokens -> 250 / 2^(2-1) in the paper convention.
      amplification: 125,
    });
    expect(model!.tokens).toHaveLength(2);
    expect(model!.tokens.map((token) => token.address)).toEqual([USDC, WUSDX]);
    // Rate scaling: balance * rate, price / rate — USD value is unchanged.
    expect(model!.tokens[1]!.balance).toBeCloseTo(1_960_784.3 * 1.02, 6);
    expect(model!.tokens[1]!.referencePriceUsd).toBeCloseTo(1, 12);
  });

  it("excludes the pool's own phantom BPT from the published balance composition", () => {
    const pricedBpt = stablePool({
      tokens: stablePool().tokens.map((token, index) => index === 0 ? { ...token, priceUsd: 1.05 } : token),
    });
    const shaped = convertToGtNewPools([pricedBpt], chainAddressToId, symbolToChainScopedIds).get("usdc-circle")![0]!;

    // The BPT is the pool's own LP token, not a swap asset: balance evidence must
    // describe the same notional scope as the contributing TVL.
    expect(shaped.measurement?.balanceMeasured).toBe(true);
    expect(shaped.balanceDetails?.map((detail) => detail.symbol)).toEqual(["USDC", "WUSDX"]);
    expect(shaped.balanceRatio).toBeCloseTo(0.8, 6);

    const unpricedBpt = stablePool();
    const measured = convertToGtNewPools([unpricedBpt], chainAddressToId, symbolToChainScopedIds).get("usdc-circle")![0]!;
    expect(measured.measurement?.balanceMeasured).toBe(true);
    expect(measured.balanceRatio).toBeCloseTo(0.8, 6);
  });

  it("emits a P4-compatible gate for every reviewed Balancer model failure", () => {
    const cases: Array<{
      label: string;
      pool: DexApiPool;
      reason: NonNullable<DexApiPool["executionCapabilityGate"]>["reason"];
    }> = [
      {
        label: "paused",
        pool: stablePool({
          executionCapabilityGate: { family: "balancer-amm", reason: "paused-or-swap-disabled" },
        }),
        reason: "paused-or-swap-disabled",
      },
      {
        label: "unreviewed hook or rate provider",
        pool: stablePool({
          executionCapabilityGate: { family: "balancer-amm", reason: "rate-bearing-inputs" },
        }),
        reason: "rate-bearing-inputs",
      },
      { label: "missing amp", pool: stablePool({ amp: undefined }), reason: "incomplete-exact-capture" },
      { label: "invalid amp", pool: stablePool({ amp: 0 }), reason: "invalid-invariant-parameters" },
      {
        label: "missing rate",
        pool: stablePool({
          tokens: stablePool().tokens.map((token, index) => index === 2 ? { ...token, priceRate: null } : token),
        }),
        reason: "incomplete-exact-capture",
      },
      {
        label: "invalid rate",
        pool: stablePool({
          tokens: stablePool().tokens.map((token, index) => index === 2 ? { ...token, priceRate: 0 } : token),
        }),
        reason: "invalid-invariant-parameters",
      },
      {
        label: "missing weight",
        pool: twoTokenPool({
          tokens: twoTokenPool().tokens.map((token, index) => index === 1 ? { ...token, weight: null } : token),
        }),
        reason: "incomplete-exact-capture",
      },
      {
        label: "invalid weight",
        pool: twoTokenPool({
          tokens: twoTokenPool().tokens.map((token, index) => ({ ...token, weight: index === 0 ? 0.8 : 0.5 })),
        }),
        reason: "invalid-invariant-parameters",
      },
      { label: "missing fee", pool: twoTokenPool({ feeRate: null }), reason: "incomplete-exact-capture" },
      { label: "invalid fee", pool: twoTokenPool({ feeRate: -0.01 }), reason: "invalid-invariant-parameters" },
      {
        label: "missing token identity",
        pool: twoTokenPool({
          tokens: twoTokenPool().tokens.map((token, index) => index === 1 ? { ...token, symbol: "" } : token),
        }),
        reason: "incomplete-exact-capture",
      },
      {
        label: "ambiguous token identity",
        pool: twoTokenPool({
          tokens: twoTokenPool().tokens.map((token, index) => index === 1 ? { ...token, address: USDC } : token),
        }),
        reason: "ambiguous-token-identity",
      },
      { label: "missing balances", pool: twoTokenPool({ balances: null }), reason: "incomplete-exact-capture" },
      { label: "invalid balance", pool: twoTokenPool({ balances: [2_500_000, 0] }), reason: "invalid-invariant-parameters" },
      { label: "custom invariant", pool: twoTokenPool({ poolType: "balancer-custom" }), reason: "unsupported-invariant" },
    ];

    for (const testCase of cases) {
      const retained = retainedPoolFor(testCase.pool);
      expect(retained.extra?.ammExecutionModel, testCase.label).toBeUndefined();
      expect(retained.extra?.executionCapabilityGate, testCase.label).toEqual({
        family: "balancer-amm",
        reason: testCase.reason,
      });
      const p4 = buildP4DexExitRouteObservations({
        stablecoinId: "usdc-circle",
        retainedPools: [retained],
        observedAt: 1_752_560_000,
      });
      expect(p4.coverage.unsupportedReasons, testCase.label).toEqual({
        [`executionCapabilityGate:balancer-amm:${testCase.reason}`]: 1,
      });
    }
  });

  it("enriches an exact duplicate with the gate instead of leaving generic direct evidence", () => {
    const metrics = initSourcePoolGraph("usdc-circle", "USDC");
    metrics.pools.push({
      poolId: `ethereum:${POOL_ADDRESS}`,
      project: "balancer",
      chain: "Ethereum",
      tvlUsd: 4_500_000,
      symbol: "USDC / wUSDX",
      volumeUsd1d: 100_000,
      poolType: "balancer-stable",
      source: "dl",
    });
    const shaped = convertToGtNewPools(
      [stablePool({ executionCapabilityGate: { family: "balancer-amm", reason: "rate-bearing-inputs" } })],
      chainAddressToId,
      symbolToChainScopedIds,
    ).get("usdc-circle")![0]!;

    addSecondaryPoolContribution(
      new Map([["usdc-circle", metrics]]),
      "usdc-circle",
      "USDC",
      shaped,
    );

    expect(metrics.pools).toHaveLength(1);
    expect(metrics.pools[0]?.extra?.executionCapabilityGate).toEqual({
      family: "balancer-amm",
      reason: "rate-bearing-inputs",
    });
  });
});

describe("Raydium standard AMM execution gates", () => {
  const USDC = "UsdcMint111111111111111111111111111111111";
  const USDT = "UsdtMint111111111111111111111111111111111";
  const chainAddressToId = new Map([[`solana:${USDC}`, "usdc-circle"]]);

  function raydiumPool(overrides: Partial<DexApiPool> = {}): DexApiPool {
    return makeDirectPool({
      source: "raydium",
      chain: "solana",
      poolAddress: "RaydiumPool111111111111111111111111111111",
      poolType: "raydium-amm",
      tokens: [
        { address: USDC, symbol: "USDC", decimals: 6, priceUsd: 1 },
        { address: USDT, symbol: "USDT", decimals: 6, priceUsd: 1 },
      ],
      feeRate: 0.0025,
      balances: [2_000_000, 2_000_000],
      balancesNormalized: true,
      ...overrides,
    });
  }

  it("retains missing-reserve, missing-fee, and ambiguous-identity failures as gates", () => {
    const cases = [
      { pool: raydiumPool({ balances: null }), reason: "incomplete-exact-capture" },
      { pool: raydiumPool({ feeRate: null }), reason: "incomplete-exact-capture" },
      {
        pool: raydiumPool({
          tokens: raydiumPool().tokens.map((token, index) => index === 1 ? { ...token, address: USDC } : token),
        }),
        reason: "ambiguous-token-identity",
      },
    ] as const;

    for (const testCase of cases) {
      const shaped = convertToGtNewPools(
        [testCase.pool],
        chainAddressToId,
        new Map(),
      ).get("usdc-circle")![0]!;
      const metrics = new Map();
      addSecondaryPoolContribution(metrics, "usdc-circle", "USDC", shaped);
      const retained = metrics.get("usdc-circle")!.pools[0]!;
      expect(retained.extra?.executionCapabilityGate).toEqual({
        family: "raydium-amm",
        reason: testCase.reason,
      });
      expect(retained.extra?.ammExecutionModel).toBeUndefined();
    }
  });
});

describe("Raydium pool-implied counter-asset reference", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const WSOL = "So11111111111111111111111111111111111111112";
  const USYC = "7LWanZteUKtvFjv4MHYgKXXdAuCQYFPJysL9pxxdRQGn";
  const POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
  const chainAddressToId = new Map([
    [`solana:${USDC}`, "usdc-circle"],
    [`solana:${USYC}`, "usyc-hashnote"],
  ]);
  const symbolToChainScopedIds = new Map<string, Map<string, string[]>>();

  function raydiumPool(overrides: Partial<DexApiPool> = {}): DexApiPool {
    return makeDirectPool({
      source: "raydium",
      chain: "solana",
      poolAddress: POOL,
      poolType: "raydium-amm",
      // Raydium list rows carry no per-token USD price — only the pool spot
      // price of tokens[0] denominated in tokens[1].
      price: 75.86,
      tokens: [
        { address: WSOL, symbol: "WSOL", decimals: 9, priceUsd: null },
        { address: USDC, symbol: "USDC", decimals: 6, priceUsd: null },
      ],
      feeRate: 0.0025,
      balances: [65_729.55, 4_986_506.19],
      balancesNormalized: true,
      // Reserve-consistent TVL (matches the modeled value within the P4 bound).
      tvlUsd: 9_954_378,
      ...overrides,
    });
  }

  function modelFor(pool: DexApiPool, trackedStablecoinPrices?: Map<string, number>) {
    return convertToGtNewPools([pool], chainAddressToId, symbolToChainScopedIds, undefined, trackedStablecoinPrices)
      .get("usdc-circle")?.[0] ?? null;
  }

  it("completes exact capture by implying the counter-asset reference from the pool price", () => {
    const shaped = modelFor(raydiumPool());
    expect(shaped?.executionCapabilityGate).toBeUndefined();
    const model = shaped?.ammExecutionModel;
    expect(model).not.toBeNull();
    expect(DexAmmExecutionModelSchema.parse(model)).toMatchObject({
      source: "raydium",
      invariant: "constant-product",
      trackedTokenIndex: 1,
      feeRate: 0.0025,
    });
    const [wsol, usdc] = model!.tokens;
    // Tracked anchor keeps its direct peg reference.
    expect(usdc).toMatchObject({
      address: USDC,
      referencePriceUsd: 1,
      referencePriceSource: "peg-reference",
      trackedAssetId: "usdc-circle",
    });
    // Counter asset is implied: price(WSOL in USDC) * anchor(USDC).
    expect(wsol).toMatchObject({ address: WSOL, referencePriceSource: "pool-implied" });
    expect(wsol!.referencePriceUsd).toBeCloseTo(75.86, 6);
  });

  it("implies the counter reference in the opposite token order", () => {
    // price of tokens[0] (USDC) in tokens[1] (WSOL): 1 / 75.86.
    const shaped = modelFor(
      raydiumPool({
        price: 1 / 75.86,
        tokens: [
          { address: USDC, symbol: "USDC", decimals: 6, priceUsd: null },
          { address: WSOL, symbol: "WSOL", decimals: 9, priceUsd: null },
        ],
        balances: [4_986_506.19, 65_729.55],
      }),
    );
    const model = shaped?.ammExecutionModel;
    expect(model?.trackedTokenIndex).toBe(0);
    expect(model?.tokens[1]).toMatchObject({ address: WSOL, referencePriceSource: "pool-implied" });
    expect(model!.tokens[1]!.referencePriceUsd).toBeCloseTo(75.86, 6);
  });

  it("anchors the implied reference on the tracked market price when present", () => {
    const shaped = modelFor(raydiumPool(), new Map([["usdc-circle", 0.9999]]));
    const model = shaped?.ammExecutionModel;
    expect(model?.tokens[1]).toMatchObject({ referencePriceSource: "tracked-market", referencePriceUsd: 0.9999 });
    expect(model?.tokens[0]).toMatchObject({ referencePriceSource: "pool-implied" });
    expect(model!.tokens[0]!.referencePriceUsd).toBeCloseTo(75.86 * 0.9999, 6);
  });

  it("retains the exact execution model in the retained PoolEntry", () => {
    const shaped = modelFor(raydiumPool())!;
    expect(shaped.ammExecutionModel).toBeDefined();
    const metrics = new Map<string, SourcePoolGraph>();
    addSecondaryPoolContribution(metrics, "usdc-circle", "USDC", shaped);
    expect(metrics.get("usdc-circle")?.pools[0]?.extra?.ammExecutionModel).toEqual(shaped.ammExecutionModel);
  });

  it("produces a schema-valid model with positive diagnostic capacity and no score eligibility", () => {
    const shaped = modelFor(raydiumPool());
    expect(shaped).not.toBeNull();
    expect(DexAmmExecutionModelSchema.safeParse(shaped!.ammExecutionModel).success).toBe(true);
    const metrics = new Map();
    addSecondaryPoolContribution(metrics, "usdc-circle", "USDC", shaped!);
    const retained = metrics.get("usdc-circle")!.pools[0]!;
    const p4 = buildP4DexExitRouteObservations({
      stablecoinId: "usdc-circle",
      retainedPools: [retained],
      observedAt: 1_752_560_000,
    });
    expect(p4.coverage.unsupportedReasons).toEqual({});
    expect(p4.observations).toHaveLength(1);
    expect(p4.observations[0]).toMatchObject({
      evidenceKind: "reserve-based-amm-simulation",
      scoreEligible: false,
      confidence: "low",
      output: { kind: "collateral" },
    });
    expect(p4.observations[0]!.executableUsd).toBeGreaterThan(0);
    expect(p4.observations[0]!.capacityCurve!.length).toBeGreaterThan(0);
    expect(p4.coverage.scoreEligibleObservationCount).toBe(0);
    expect(p4.coverage.scoreEligiblePoolCount).toBe(0);
  });

  it("still gates when the pool price is missing or the counter identity is broken", () => {
    const cases = [
      { label: "missing pool price", pool: raydiumPool({ price: null }) },
      { label: "non-positive pool price", pool: raydiumPool({ price: 0 }) },
      {
        label: "broken counter identity",
        pool: raydiumPool({
          tokens: [
            { address: WSOL, symbol: "", decimals: 9, priceUsd: null },
            { address: USDC, symbol: "USDC", decimals: 6, priceUsd: null },
          ],
        }),
      },
      {
        label: "non-positive counter balance",
        pool: raydiumPool({ balances: [0, 4_986_506.19] }),
        reason: "invalid-invariant-parameters",
      },
    ] as const;

    for (const testCase of cases) {
      const shaped = modelFor(testCase.pool);
      expect(shaped?.ammExecutionModel, testCase.label).toBeUndefined();
      expect(shaped?.executionCapabilityGate, testCase.label).toEqual({
        family: "raydium-amm",
        reason: "reason" in testCase ? testCase.reason : "incomplete-exact-capture",
      });
    }
  });

  it("keeps direct source pricing ahead of the pool-implied fallback", () => {
    const shaped = modelFor(
      raydiumPool({
        tokens: [
          { address: WSOL, symbol: "WSOL", decimals: 9, priceUsd: 76.1 },
          { address: USDC, symbol: "USDC", decimals: 6, priceUsd: null },
        ],
      }),
    );
    expect(shaped?.ammExecutionModel?.tokens[0]).toMatchObject({
      referencePriceUsd: 76.1,
      referencePriceSource: "source-token-usd",
    });
  });

  it("does not imply references for unresolved tracked assets", () => {
    const shaped = modelFor(
      raydiumPool({
        price: 0.5,
        tokens: [
          { address: USYC, symbol: "USYC", decimals: 6, priceUsd: null },
          { address: USDC, symbol: "USDC", decimals: 6, priceUsd: null },
        ],
        balances: [1_000_000, 500_000],
      }),
    );

    expect(shaped?.ammExecutionModel).toBeUndefined();
    expect(shaped?.executionCapabilityGate).toEqual({
      family: "raydium-amm",
      reason: "incomplete-exact-capture",
    });
  });
});

describe("secondary pool telemetry", () => {
  it("retains case-distinct Solana pools as separate telemetry", () => {
    const metrics = new Map<string, SourcePoolGraph>();
    const basePool: GtNewPool = {
      address: "PoolCase",
      chain: "solana",
      dexId: "raydium",
      name: "raydium:USDC / USDT",
      tvlUsd: 1_000_000,
      volume24hUsd: 50_000,
      qualityMultiplier: 0.8,
      maturityDays: 30,
      price: 1,
      symbol: "USDC / USDT",
      poolType: "raydium-amm",
      sourceFamily: "direct_api",
    };

    addSecondaryPoolContribution(metrics, "usdc-circle", "USDC", basePool);
    addSecondaryPoolContribution(metrics, "usdc-circle", "USDC", { ...basePool, address: "poolCase" });

    expect(metrics.get("usdc-circle")?.pools).toHaveLength(2);
    expect(metrics.get("usdc-circle")?.pools.map((pool) => pool.poolId)).toEqual([
      "solana:PoolCase",
      "solana:poolCase",
    ]);
  });
});

describe("computeWeightedMedianPrice", () => {
  it("preserves the lower discrete value at an exact half-weight boundary", () => {
    expect(computeWeightedMedianPrice([
      { price: 1.01, weight: 5 },
      { price: 0.99, weight: 5 },
    ])).toBe(0.99);
  });

  it("keeps price-domain filtering around the shared weighted median", () => {
    expect(computeWeightedMedianPrice([
      { price: -1, weight: 100 },
      { price: 1, weight: 0 },
      { price: 1.02, weight: 2 },
      { price: Number.NaN, weight: 50 },
    ])).toBe(1.02);
    expect(computeWeightedMedianPrice([])).toBeNull();
  });
});

describe("aggregateProtocolPrices", () => {
  it("aggregates pool-challenge observations by protocol and preserves representatives", () => {
    expect(aggregateProtocolPrices([
      {
        protocol: "curve",
        price: 0.79,
        tvl: 200_000,
        chain: "ethereum",
        observedAt: 1_700_000_020,
        poolAddress: "0xcurve-old",
        side: "base",
      },
      {
        protocol: "curve",
        price: 0.81,
        tvl: 200_000,
        chain: "base",
        observedAt: 1_700_000_010,
        poolAddress: "0xcurve-new",
        side: "quote",
      },
      {
        protocol: "uniswap",
        price: 0.84,
        tvl: 400_000,
        chain: "ethereum",
        observedAt: 1_700_000_030,
        poolAddress: "0xuniswap",
        side: "quote",
      },
      { protocol: "invalid", price: Number.NaN, tvl: 100_000 },
      { protocol: "invalid", price: 1, tvl: 0 },
    ])).toEqual([
      {
        protocol: "curve",
        price: 0.79,
        tvl: 400_000,
        chain: "multi",
        observedAt: 1_700_000_010,
        representativePoolAddress: "0xcurve-old",
        representativeSide: "base",
      },
      {
        protocol: "uniswap",
        price: 0.84,
        tvl: 400_000,
        chain: "ethereum",
        observedAt: 1_700_000_030,
        representativePoolAddress: "0xuniswap",
        representativeSide: "quote",
      },
    ]);
  });

  it("returns no groups when every pool observation is invalid", () => {
    expect(aggregateProtocolPrices([
      { protocol: "curve", price: Number.POSITIVE_INFINITY, tvl: 1 },
      { protocol: "uniswap", price: 1, tvl: Number.NEGATIVE_INFINITY },
    ])).toEqual([]);
  });
});

// Empty address + USD reference symbol resolves to a $1 reference price via the
// symbol fallback in getTokenReferenceUsdPrice, so each side's USD estimate is
// just its raw token volume — letting us assert the merge math directly.
function usdToken(symbol: string): DexApiPoolToken {
  return { address: "", symbol, decimals: 6 };
}

function pool(symbols: string[], tokenVolumes24h: number[], volume24hUsd: number): DexApiPool {
  return {
    source: "balancer",
    chain: "ethereum",
    poolAddress: "0xpool",
    poolType: "weighted",
    tokens: symbols.map(usdToken),
    price: 1,
    tvlUsd: 0,
    volume24hUsd,
    feeRate: null,
    balances: null,
    tokenVolumes24h,
  };
}

const NO_REFS = new Map<string, string>();
const NO_SYMBOL_REFS = new Map<string, Map<string, string[]>>();

describe("derivePoolVolume24hUsd", () => {
  it("averages the two per-side USD estimates for a 2-token pool", () => {
    const result = derivePoolVolume24hUsd(
      pool(["USDC", "USDT"], [75000, 25000], 999),
      NO_REFS,
      NO_SYMBOL_REFS,
    );
    expect(result).toBe(50000); // (75000 + 25000) / 2
  });

  it("returns the raw source volume for a 3+ token pool instead of averaging", () => {
    const result = derivePoolVolume24hUsd(
      pool(["USDC", "USDT", "DAI"], [75000, 25000, 50000], 120000),
      NO_REFS,
      NO_SYMBOL_REFS,
    );
    // Averaging 3 independent estimates of the same economic flow is wrong;
    // the raw source value is kept instead.
    expect(result).toBe(120000);
  });

  it("values native volume from a direct USD quote and preserves its observation clock", () => {
    const quoted = pool(["OTHER", "USDC"], [100, 0], 999);
    quoted.tokens[0] = { ...quoted.tokens[0], priceUsd: 1.25 };
    quoted.readStartedAtSec = 1_790_000_000;
    expect(derivePoolVolume24hUsd(quoted, NO_REFS, NO_SYMBOL_REFS)).toBe(125);
    expect(deriveTokenUsdObservation(quoted, 0, "other", NO_REFS, NO_SYMBOL_REFS, undefined, 1_790_000_010))
      .toEqual({ price: 1.25, observedAt: 1_790_000_000 });
  });
});

describe("getTokenReferenceUsdPrice", () => {
  const asUsdf = {
    address: "0x917af46b3c3c6e1bb7286b9f59637fb7c65851fb",
    symbol: "asUSDF",
    decimals: 18,
  };
  const addressRefs = new Map([[`bsc:${asUsdf.address}`, "asusdf-astherus"]]);

  it("fails a tracked NAV token closed when no trusted live price is available", () => {
    expect(getTokenReferenceUsdPrice(asUsdf, "bsc", addressRefs, NO_SYMBOL_REFS)).toBeNull();
  });

  it("uses a trusted live NAV price when one is available", () => {
    expect(
      getTokenReferenceUsdPrice(
        asUsdf,
        "bsc",
        addressRefs,
        NO_SYMBOL_REFS,
        undefined,
        new Map([["asusdf-astherus", 1.061756]]),
      ),
    ).toBe(1.061756);
  });
});

describe("buildFxReferenceClosureMarks", () => {
  it("keeps an untracked-price leg's open-session FX basis only during a closure and while the reference is fresh", () => {
    const at = Date.parse("2026-11-21T09:00:00Z") / 1000;
    const fixing = Date.parse("2026-11-20T13:10:00Z") / 1000;
    const refs = { rates: { peggedEUR: 1.09 }, type: "fresh" as const, updatedAt: fixing, updatedAtByPeg: { peggedEUR: fixing },
      typeByPeg: { peggedEUR: "fresh" as const }, sourceModeByPeg: { peggedEUR: "live" as const },
      sourceCadenceByPeg: { peggedEUR: "business-daily" as const }, sourceDateByPeg: { peggedEUR: "2026-11-20" } };
    const id = "eurcv-societe-generale-forge";
    const marks = buildFxReferenceClosureMarks(new Map(), refs, at, [id, "usdc-circle"]);
    expect([...marks.keys()]).toEqual([id]);
    const prices = Object.assign(new Map<string, number>(), { marketMarks: marks });
    expect(getClosedReferenceDexValuation(prices, id, at)?.mark).toMatchObject({ priceUsd: 1.09, source: "fx-reference:peggedEUR" });
    expect(getAdmittedDexMarketMark(prices, id, at)).toBeNull();
    expect(buildFxReferenceClosureMarks(new Map([[id, 1.09]]), refs, at, [id]).size).toBe(0);
    expect(buildFxReferenceClosureMarks(new Map(), refs, Date.parse("2026-11-20T15:00:00Z") / 1000, [id]).size).toBe(0);
    expect(isClosureValuationMark(marks.get(id), at, fixing + 7 * 86_400)).toBe(false);
  });
});
