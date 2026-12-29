import { describe, expect, it } from "vitest";
import { buildChainAddressToId, buildSymbolToChainScopedIds } from "../dex-liquidity/__tests__/fetch-primary.test-support";
import type { DexApiPool } from "../../lib/dex-api-types";
import { convertToGtNewPools as convertToGtNewPoolsImpl, extractPriceObservations as extractPriceObservationsImpl, DIRECT_API_POOL_MIN_TVL_USD, DIRECT_API_PRICE_MIN_TVL_USD, hydrateDirectApiPoolMetadata, normalizeDexApiPoolsForMerge } from "../../lib/dex-api-pool-shaping";
const USDC_ADDRESS = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT_ADDRESS = "0xdac17f958d2ee523a2206206994597c13d831ec7";

const PRICE_ASSESSED_AT = 100_000;
const QUOTE_OBSERVED_AT = PRICE_ASSESSED_AT - 60;

const CHECKSUM_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const CHECKSUM_USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";

function apiPool(overrides: Partial<DexApiPool> = {}): DexApiPool {
  return {
    source: "fluid",
    chain: "ethereum",
    poolAddress: "0xpool1",
    poolType: "fluid-dex",
    tokens: [
      poolToken(CHECKSUM_USDC, "USDC", 6),
      poolToken(CHECKSUM_USDT, "USDT", 6),
    ],
    price: 0.9998,
    ratioObservedAtSec: PRICE_ASSESSED_AT - 20,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    feeRate: 0.0001,
    balances: [250_000, 250_000],
    ...overrides,
  };
}

function datedMarketPrices(prices: Map<string, number>) {
  return Object.assign(prices, { marketMarks: new Map([...prices].map(([id, priceUsd]) => [
    id, { priceUsd, observedAtSec: QUOTE_OBSERVED_AT, source: "kraken+coinbase" },
  ])) });
}

/** Chain-scoped lookups for the pools under test; tracked coins default to a $1 price. */
function scopedLookups(
  pools: DexApiPool[],
  addressToId: Map<string, string>,
  symbolToIds: Map<string, string[]>,
  trackedStablecoinPrices?: Map<string, number>,
) {
  const chains = [...new Set(pools.map((pool) => pool.chain.toLowerCase()))];
  return {
    chainAddressToId: buildChainAddressToId(addressToId, chains),
    symbolToChainScopedIds: buildSymbolToChainScopedIds(symbolToIds, chains),
    prices: trackedStablecoinPrices ?? new Map([...new Set(addressToId.values())].map((stablecoinId) => [stablecoinId, 1])),
  };
}

function convertToGtNewPools(
  pools: DexApiPool[],
  addressToId: Map<string, string>,
  symbolToIds: Map<string, string[]> = new Map(),
  trackedStablecoinPrices?: Map<string, number>,
) {
  const scoped = scopedLookups(pools, addressToId, symbolToIds, trackedStablecoinPrices);
  return convertToGtNewPoolsImpl(
    pools,
    scoped.chainAddressToId,
    scoped.symbolToChainScopedIds,
    undefined,
    scoped.prices,
    undefined,
    undefined,
    PRICE_ASSESSED_AT,
  );
}

function extractPriceObservations(
  pools: DexApiPool[],
  addressToId: Map<string, string>,
  symbolToIds: Map<string, string[]> = new Map(),
  trackedStablecoinPrices?: Map<string, number>,
) {
  const scoped = scopedLookups(pools, addressToId, symbolToIds, trackedStablecoinPrices);
  return extractPriceObservationsImpl(
    pools,
    scoped.chainAddressToId,
    scoped.symbolToChainScopedIds,
    undefined,
    datedMarketPrices(scoped.prices),
    PRICE_ASSESSED_AT,
  );
}

const usdcAddressMap = () => new Map([[USDC_ADDRESS, "usdc"]]);

const usdcUsdtAddressMap = () => new Map([
  [USDC_ADDRESS, "usdc"],
  [USDT_ADDRESS, "usdt"],
]);

function poolToken(address: string, symbol: string, decimals: number, priceUsd?: number) {
  const token = { address, symbol, decimals };
  return priceUsd === undefined ? token : { ...token, priceUsd };
}

function raydiumPool(balance: number, tokens: DexApiPool["tokens"]): DexApiPool {
  return apiPool({
    source: "raydium",
    chain: "solana",
    poolType: "raydium-amm",
    balances: [balance, balance],
    balancesNormalized: true,
    feeRate: 0.0025,
    tokens,
  });
}

function convertByUsdcSymbol(address: string) {
  const tokens = [poolToken(address, "USDC", 6), poolToken(CHECKSUM_USDT, "USDT", 6)];
  return convertToGtNewPools([apiPool({ tokens })], new Map(), new Map([["USDC", ["usdc"]]]));
}

describe("convertToGtNewPools", () => {
  it("matches pool token address to stablecoin ID", () => {
    const result = convertToGtNewPools([apiPool()], usdcAddressMap());
    expect(result.get("usdc")).toHaveLength(1);
    expect(result.get("usdc")![0].sourceFamily).toBe("direct_api");
    expect(result.get("usdc")![0].poolType).toBe("fluid-dex");
  });

  it("falls back to symbol matching when the token address is missing", () => {
    const result = convertByUsdcSymbol("");
    expect(result.get("usdc")).toHaveLength(1);
  });

  it("does not fall back to symbol matching when an unknown address is present", () => {
    const result = convertByUsdcSymbol("0xunknown-usdc");
    expect(result.size).toBe(0);
  });

  it("skips pools below TVL threshold", () => {
    const pool = apiPool({ tvlUsd: 5_000 });
    const result = convertToGtNewPools([pool], usdcAddressMap());
    expect(result.size).toBe(0);
  });

  it("skips tokens not matching any stablecoin", () => {
    const result = convertToGtNewPools([apiPool()], new Map());
    expect(result.size).toBe(0);
  });

  it("matches both tokens when both are tracked stablecoins", () => {
    const result = convertToGtNewPools([apiPool()], usdcUsdtAddressMap());
    expect(result.get("usdc")).toHaveLength(1);
    expect(result.get("usdt")).toHaveLength(1);
  });

  it("sets correct GtNewPool fields", () => {
    const result = convertToGtNewPools([apiPool()], usdcAddressMap());
    const gtPool = result.get("usdc")![0];
    expect(gtPool.address).toBe("0xpool1");
    expect(gtPool.chain).toBe("ethereum");
    expect(gtPool.dexId).toBe("fluid");
    expect(gtPool.name).toContain("fluid:");
    expect(gtPool.tvlUsd).toBe(500_000);
    expect(gtPool.volume24hUsd).toBe(100_000);
    expect(gtPool.maturityDays).toBe(30);
    expect(gtPool.symbol).toContain("USDC");
  });

  it("retains a ratio-derived price with a verified ratio clock and an admitted market mark", () => {
    const pool = apiPool({
      tokens: [
        poolToken("0xusr", "USR", 18),
        poolToken(USDC_ADDRESS, "USDC", 6),
      ],
      price: 0.99,
    });
    const addressToId = new Map([
      ["0xusr", "usr-resolv"],
      [USDC_ADDRESS, "usdc-circle"],
    ]);

    const result = convertToGtNewPools(
      [pool],
      addressToId,
      new Map(),
      datedMarketPrices(new Map([
        ["usr-resolv", 0.99],
        ["usdc-circle", 1],
      ])),
    );

    expect(result.get("usdc-circle")![0]).toMatchObject({
      price: expect.closeTo(1), priceObservedAt: QUOTE_OBSERVED_AT,
      priceCounterparty: {
        stablecoinId: "usr-resolv", priceUsd: 0.99, observedAtSec: QUOTE_OBSERVED_AT, source: "kraken+coinbase",
      },
      measurement: { priceMeasured: true },
    });
  });

  it("sets price to 0 when pool.price is null and no priceUsd", () => {
    const pool = apiPool({ price: null });
    const result = convertToGtNewPools([pool], usdcAddressMap());
    expect(result.get("usdc")![0].price).toBe(0);
  });

  it("tolerates null direct-API token symbols without crashing", () => {
    const pool = apiPool({
      tokens: [
        { address: CHECKSUM_USDC, symbol: null as unknown as string, decimals: 6 },
        poolToken(CHECKSUM_USDT, "USDT", 6),
      ],
    });
    const result = convertToGtNewPools([pool], usdcUsdtAddressMap());
    const gtPool = result.get("usdc")![0];

    expect(gtPool.symbol).toContain("0xA0b86991");
  });

  it("hydrates missing tracked token symbols from contract metadata before formatting pair labels", () => {
    const pool = apiPool({
      balancesNormalized: true,
      tokens: [
        poolToken(CHECKSUM_USDC, "", 0),
        poolToken(CHECKSUM_USDT, "", 0),
      ],
    });
    hydrateDirectApiPoolMetadata([pool], new Map([
      [`ethereum:${USDC_ADDRESS}`, { stablecoinId: "usdc", symbol: "USDC", decimals: 6, source: "contract" }],
      [`ethereum:${USDT_ADDRESS}`, { stablecoinId: "usdt", symbol: "USDT", decimals: 6, source: "contract" }],
    ]));

    const result = convertToGtNewPools([pool], usdcUsdtAddressMap());
    const gtPool = result.get("usdc")![0];

    expect(pool.tokens[0]?.symbol).toBe("USDC");
    expect(pool.tokens[0]?.decimals).toBe(6);
    expect(gtPool.symbol).toBe("USDC / USDT");
  });

  it("applies correct quality multiplier for pool type", () => {
    const result = convertToGtNewPools([apiPool()], usdcAddressMap());
    // fluid-dex quality multiplier is 0.85
    expect(result.get("usdc")![0].qualityMultiplier).toBe(0.85);
  });

  it("preserves measured balance and fee detail for direct API pools", () => {
    const pool = apiPool({
      source: "raydium",
      poolType: "raydium-clmm",
      feeRate: 0.0001,
      balances: [200_000, 300_000],
    });
    const result = convertToGtNewPools([pool], usdcUsdtAddressMap());
    const gtPool = result.get("usdc")![0];

    expect(gtPool.feeTierBps).toBe(1);
    // v7.2: only the over-held side is imbalanced.
    expect(gtPool.balanceRatio).toBe(1);
    expect(result.get("usdt")![0].balanceRatio).toBeCloseTo(2 / 3, 2);
    expect(gtPool.balanceDetails).toEqual([
      { symbol: "USDC", balancePct: 40, isTracked: true },
      { symbol: "USDT", balancePct: 60, isTracked: true },
    ]);
  });

  it("normalizes Balancer weighted pools against target weights", () => {
    const pool = apiPool({
      source: "balancer",
      poolType: "balancer-weighted",
      tokens: [
        { address: "0xusdc", symbol: "USDC", decimals: 6, priceUsd: 1, weight: 0.8 },
        { address: "0xweth", symbol: "WETH", decimals: 18, priceUsd: 1, weight: 0.2 },
      ],
      balances: [800_000, 200_000],
      feeRate: 0.003,
      price: null,
    });
    const addressToId = new Map([["0xusdc", "usdc"]]);

    const result = convertToGtNewPools([pool], addressToId);
    const gtPool = result.get("usdc")![0];

    expect(gtPool.balanceRatio).toBeCloseTo(1);
    expect(gtPool.feeTierBps).toBe(30);
  });

  it("retains a complete Raydium constant-product execution model", () => {
    const pool = raydiumPool(2_000_000, [
      poolToken("UsdcMint", "USDC", 6),
      poolToken("UsdtMint", "USDT", 6),
    ]);
    const addressToId = new Map([
      ["UsdcMint", "usdc-circle"],
      ["UsdtMint", "usdt-tether"],
    ]);

    const result = convertToGtNewPools([pool], addressToId);

    expect(result.get("usdc-circle")![0].ammExecutionModel).toEqual({
      source: "raydium",
      invariant: "constant-product",
      trackedTokenIndex: 0,
      feeRate: 0.0025,
      tokens: [
        expect.objectContaining({
          address: "UsdcMint",
          balance: 2_000_000,
          referencePriceUsd: 1,
          referencePriceSource: "tracked-market",
          trackedAssetId: "usdc-circle",
        }),
        expect.objectContaining({
          address: "UsdtMint",
          balance: 2_000_000,
          referencePriceUsd: 1,
          referencePriceSource: "tracked-market",
          trackedAssetId: "usdt-tether",
        }),
      ],
    });
    expect(result.get("usdt-tether")![0].ammExecutionModel?.trackedTokenIndex).toBe(1);
  });

  it("keeps case-distinct Solana mints in an exact execution model", () => {
    const pool = raydiumPool(1_000_000, [
      poolToken("MintCase", "USDC", 6, 1),
      poolToken("mintCase", "USDT", 6, 1),
    ]);

    const result = convertToGtNewPools([pool], new Map([["MintCase", "usdc-circle"]]), new Map());

    expect(result.get("usdc-circle")?.[0].ammExecutionModel?.tokens.map((token) => token.address)).toEqual([
      "MintCase",
      "mintCase",
    ]);
  });

  it("rejects EVM checksum variants as duplicate execution-model tokens", () => {
    const pool = apiPool({
      source: "balancer",
      chain: "ethereum",
      poolType: "balancer-weighted",
      balances: [1_000_000, 1_000_000],
      balancesNormalized: true,
      feeRate: 0.0025,
      tokens: [
        { ...poolToken("0xAbCd000000000000000000000000000000000001", "USDC", 6, 1), weight: 0.5 },
        { ...poolToken("0xaBcD000000000000000000000000000000000001", "USDC", 6, 1), weight: 0.5 },
      ],
    });

    const result = convertToGtNewPools([pool], new Map([["0xabcd000000000000000000000000000000000001", "usdc-circle"]]));

    expect(result.get("usdc-circle")).toHaveLength(2);
    expect(result.get("usdc-circle")?.every((entry) => entry.ammExecutionModel == null)).toBe(true);
  });


  it("does not construct execution models for CLMMs or incomplete weighted pools", () => {
    const tracked = new Map([["0xusdc", "usdc-circle"]]);
    const clmm = apiPool({
      source: "raydium",
      poolType: "raydium-clmm",
      balancesNormalized: true,
      tokens: [
        poolToken("0xusdc", "USDC", 6),
        poolToken("0xusdt", "USDT", 6),
      ],
    });
    const incompleteWeighted: DexApiPool = {
      ...clmm,
      source: "balancer",
      poolType: "balancer-weighted",
      tokens: [
        { address: "0xusdc", symbol: "USDC", decimals: 6, priceUsd: 1, weight: 0.8 },
        poolToken("0xweth", "WETH", 18, 1_000),
      ],
    };

    expect(convertToGtNewPools([clmm], tracked, new Map()).get("usdc-circle")![0].ammExecutionModel).toBeUndefined();
    expect(
      convertToGtNewPools([incompleteWeighted], tracked, new Map()).get("usdc-circle")![0].ammExecutionModel,
    ).toBeUndefined();
  });

  it("normalizes per-token Fluid volumes into one-sided USD volume", () => {
    const pool = apiPool({
      tokens: [
        poolToken(USDC_ADDRESS, "", 6),
        poolToken("0xweth", "", 18),
      ],
      price: 0.0005,
      tokenVolumes24h: [10_000, 5],
      volume24hUsd: 10_005,
    });
    const addressToId = new Map([[USDC_ADDRESS, "usdc-circle"]]);
    const result = convertToGtNewPools([pool], addressToId);
    expect(result.get("usdc-circle")![0].volume24hUsd).toBeCloseTo(10_000);
  });

  it("falls back to generic quality multiplier for unknown pool types", () => {
    const pool = apiPool({ poolType: "unknown-pool-type" });
    const result = convertToGtNewPools([pool], usdcAddressMap());
    expect(result.get("usdc")![0].qualityMultiplier).toBe(0.3);
  });

  it("includes pool at exactly the TVL threshold", () => {
    const pool = apiPool({ tvlUsd: DIRECT_API_POOL_MIN_TVL_USD });
    const result = convertToGtNewPools([pool], usdcAddressMap());
    expect(result.get("usdc")).toHaveLength(1);
  });
});

describe("extractPriceObservations", () => {
  it("extracts observations for matched tokens above TVL threshold", () => {
    // USDC is token[0], USDT (token[1]) is a USD reference via address lookup
    const result = extractPriceObservations([apiPool()], usdcUsdtAddressMap());
    expect(result.get("usdc")).toHaveLength(1);
    expect(result.get("usdc")![0].price).toBeCloseTo(0.9998);
    expect(result.get("usdc")![0].protocol).toBe("fluid");
  });


  it("skips pools with null price and no per-token priceUsd", () => {
    const pool = apiPool({ price: null });
    const result = extractPriceObservations([pool], usdcAddressMap());
    expect(result.size).toBe(0);
  });

  it("skips pools below $50K TVL", () => {
    const pool = apiPool({ tvlUsd: 40_000 });
    const result = extractPriceObservations([pool], usdcAddressMap());
    expect(result.size).toBe(0);
  });

  it("includes pool at exactly $50K TVL", () => {
    const pool = apiPool({ tvlUsd: DIRECT_API_PRICE_MIN_TVL_USD });
    const result = extractPriceObservations([pool], usdcUsdtAddressMap());
    expect(result.get("usdc")).toHaveLength(1);
  });

  it("does not derive price when other token is not a USD reference", () => {
    const pool = apiPool({
      tokens: [
        poolToken(USDC_ADDRESS, "USDC", 6),
        poolToken("0xweth", "WETH", 18),
      ],
    });
    // USDC is tracked but WETH is not a USD reference and not in addressToId
    const result = extractPriceObservations([pool], usdcAddressMap());
    // No price can be derived (WETH is not a USD reference)
    expect(result.size).toBe(0);
  });

  it("derives price when other token is a tracked stablecoin (not just a USD reference symbol)", () => {
    const pool = apiPool({
      tokens: [
        poolToken("0xgho", "GHO", 18),
        poolToken("0xlusd", "LUSD", 18),
      ],
      price: 1.002,
    });
    // GHO tracked, LUSD tracked — LUSD is both in addressToId AND a USD reference symbol
    const addressToId = new Map([
      ["0xgho", "gho-aave"],
      ["0xlusd", "lusd-liquity"],
    ]);
    const result = extractPriceObservations([pool], addressToId);
    // GHO (token[0]): other side (LUSD) is in addressToId → price = pool.price
    expect(result.get("gho-aave")![0].price).toBeCloseTo(1.002);
    // LUSD (token[1]): other side (GHO) is in addressToId → price = 1 / pool.price
    expect(result.get("lusd-liquity")![0].price).toBeCloseTo(1 / 1.002);
  });

  it("does not treat unknown addressed USD-reference symbols as automatic $1 quotes", () => {
    const pool = apiPool({
      tokens: [
        poolToken("0xusr", "USR", 18),
        poolToken("0xspoof-usdc", "USDC", 6),
      ],
      price: 0.25,
    });
    const addressToId = new Map([["0xusr", "usr-resolv"]]);

    const result = extractPriceObservations([pool], addressToId, new Map(), new Map([["usr-resolv", 0.2]]));

    expect(result.size).toBe(0);
  });

  it("prefers per-token priceUsd over pool.price ratio", () => {
    const pool = apiPool({
      source: "balancer",
      price: 0.95, // this should be ignored when priceUsd is available
      tokens: [
        poolToken(USDC_ADDRESS, "USDC", 6, 1.0003),
        poolToken(USDT_ADDRESS, "USDT", 6, 0.9999),
      ],
    });
    const result = extractPriceObservations([pool], usdcUsdtAddressMap());
    expect(result.get("usdc")![0].price).toBeCloseTo(1.0003);
    expect(result.get("usdt")![0].price).toBeCloseTo(0.9999);
  });

  it("skips observations with zero or negative derived price", () => {
    const pool = apiPool({
      price: 0,
    });
    const result = extractPriceObservations([pool], usdcAddressMap());
    expect(result.size).toBe(0);
  });

  it("handles multiple pools for the same stablecoin", () => {
    const pool2 = apiPool({
      poolAddress: "0xpool2",
      price: 1.0001,
      chain: "arbitrum",
    });
    const result = extractPriceObservations([apiPool(), pool2], usdcUsdtAddressMap());
    expect(result.get("usdc")).toHaveLength(2);
    expect(result.get("usdc")![0].chain).toBe("ethereum");
    expect(result.get("usdc")![1].chain).toBe("arbitrum");
  });

  it("does not emit price observations for symbol-only matches when an unknown address is present", () => {
    const symbolToIds = new Map([["USDC", ["usdc"]]]);
    const pool = apiPool({
      tokens: [poolToken("0xunknown-usdc", "USDC", 6), poolToken(CHECKSUM_USDT, "USDT", 6)],
    });
    const result = extractPriceObservations([pool], new Map(), symbolToIds);
    expect(result.size).toBe(0);
  });
});

describe("normalizeDexApiPoolsForMerge", () => {
  it("drops pools with invalid USD TVL units", () => {
    const result = normalizeDexApiPoolsForMerge([
      apiPool({ tvlUsd: Number.POSITIVE_INFINITY }),
      apiPool({ poolAddress: "0xpool-valid" }),
    ]);

    expect(result.skippedInvalidUnitCount).toBe(1);
    expect(result.pools.map((pool) => pool.poolAddress)).toEqual(["0xpool-valid"]);
  });

  it("normalizes optional numeric fields without dropping otherwise usable pools", () => {
    const result = normalizeDexApiPoolsForMerge([
      {
        ...apiPool(),
        price: -1,
        volume24hUsd: -10,
        feeRate: Number.NaN,
        balances: [250_000, -1],
        tokenVolumes24h: [1_000, Number.NaN],
        tokens: [
          { ...poolToken(CHECKSUM_USDC, "USDC", 6), priceUsd: -1, weight: Number.NaN },
          { ...poolToken(CHECKSUM_USDT, "USDT", 6), priceUsd: 1, weight: 0.5 },
        ],
      },
    ]);

    expect(result.skippedInvalidUnitCount).toBe(0);
    expect(result.pools[0]).toMatchObject({
      price: null,
      // v6.9: an invalid volume is unknown, never a measured zero.
      volume24hUsd: null,
      feeRate: null,
      balances: null,
      tokenVolumes24h: null,
    });
    expect(result.pools[0]!.tokens[0]).toMatchObject({
      priceUsd: null,
      weight: null,
    });
    expect(result.pools[0]!.tokens[1]).toMatchObject({
      priceUsd: 1,
      weight: 0.5,
    });
  });
});
