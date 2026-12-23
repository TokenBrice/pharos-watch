import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { classifyCgPool, parseCgPool } from "../coingecko-onchain-shared";
import {
  aggregateCgTickersByExchange,
  buildCgTickerExchangeSummaries,
  buildCgTickerPriceObservations,
  dexPriceEvidenceWeight,
  filterValidCgTickers,
} from "../coingecko-tickers-shared";
import { fetchGtTokenPools, getGtPoolType, parseGtPool } from "../geckoterminal-shared";
import type { CgTicker, GtPool } from "../types";
import { classifyDexDeploymentOutcomes } from "../../dex-discovery/deployment-outcomes";

function makeCgPool(
  overrides: Partial<{
    dexId: string;
    address: string;
    reserveUsd: string | null;
    volumeUsd24h: string | null;
    baseAddress: string;
    quoteAddress: string;
    basePriceUsd: string | null;
    quotePriceUsd: string | null;
    name: string;
    createdAt: string | null;
    feePct: string | null;
    lockedLiquidityPct: string | null;
  }> = {},
) {
  const attributes = {
    address: overrides.address ?? "0xPool",
    name: overrides.name ?? "USDC / USDT",
    pool_created_at: overrides.createdAt ?? "2025-01-01T00:00:00.000Z",
    base_token_price_usd: overrides.basePriceUsd ?? "1.00",
    quote_token_price_usd: overrides.quotePriceUsd ?? "1.00",
    reserve_in_usd: overrides.reserveUsd ?? "150000",
    volume_usd: { h24: overrides.volumeUsd24h ?? "25000" },
    ...(overrides.feePct !== undefined ? { pool_fee_percentage: overrides.feePct } : {}),
    ...(overrides.lockedLiquidityPct !== undefined
      ? { locked_liquidity_percentage: overrides.lockedLiquidityPct }
      : {}),
  };
  return {
    id: "pool-1",
    type: "pool",
    attributes,
    relationships: {
      base_token: { data: { id: `token_${overrides.baseAddress ?? "0xBase"}`, type: "token" } },
      quote_token: { data: { id: `token_${overrides.quoteAddress ?? "0xQuote"}`, type: "token" } },
      dex: { data: { id: overrides.dexId ?? "uniswap-v3", type: "dex" } },
    },
  };
}

describe("CoinGecko onchain shared helpers", () => {
  it("parses CG pools and classifies fee buckets with locked-liquidity propagation", () => {
    const parsed = parseCgPool(makeCgPool({ feePct: "0.05", lockedLiquidityPct: "37.5" }) as never, "ethereum");

    expect(parsed).not.toBeNull();

    const classified = classifyCgPool(parsed!, {
      pool_fee_percentage: "0.05",
      locked_liquidity_percentage: "37.5",
    });

    expect(parsed).toMatchObject({
      dexId: "uniswap-v3",
      poolAddress: "0xpool",
      tvlUsd: 150000,
      volume24hUsd: 25000,
      baseTokenAddress: "0xbase",
      quoteTokenAddress: "0xquote",
    });
    expect(classified).toMatchObject({
      qualityMultiplier: 0.85,
      poolType: "cg-cl-5bp",
      feePercentage: 0.05,
      lockedLiquidityPct: 37.5,
      balanceRatio: null,
    });
  });

  it("drops CG pools with missing relationship data instead of throwing", () => {
    const malformed = {
      ...makeCgPool(),
      relationships: {
        ...makeCgPool().relationships,
        base_token: { data: null },
      },
    };

    expect(parseCgPool(malformed as never, "ethereum")).toBeNull();
  });

  it("falls back to dex-quality classification when fee data is absent", () => {
    const parsed = parseCgPool(
      makeCgPool({
        dexId: "curve-stable-swap",
        feePct: null,
        basePriceUsd: "1.00",
        quotePriceUsd: "0.99",
      }) as never,
      "ethereum",
    );

    expect(parsed).not.toBeNull();

    const classified = classifyCgPool(parsed!, {
      pool_fee_percentage: null,
      locked_liquidity_percentage: null,
    });

    expect(classified.poolType).toBe("cg-stable-amm");
    expect(classified.qualityMultiplier).toBe(0.3);
    expect(classified.feePercentage).toBeNull();
    expect(classified.balanceRatio).toBeNull();
  });

  // CoinGecko 2026-12-23: /pools/multi returns pool_fee_percentage, /tokens/{address}/pools omits it.
  it.each([
    ["pancakeswap-v3-bsc", "USD1 / USDT 0.01%", "0.01", 1.1, "cg-cl-1bp"],
    ["kumbaya", "stcUSD / USDm 0.05%", "0.05", 0.85, "cg-cl-5bp"],
    ["uniswap-v4-unichain", "⨎₤¥ / USD0 99.9%", "99.9", 0.3, "cg-wide-fee"],
    ["pancakeswap_v2", "META / UUSD", null, 0.3, "cg-amm"],
    // The class the PancakeSwap and Slipstream readers give the same fee.
    ["pancakeswap-v3-ethereum", "apyUSD / apxUSD 0.25%", "0.25", 0.7, "cg-cl-30bp"],
    ["aerodrome-slipstream", "WETH / USDC 1%", "1", 0.4, "cg-wide-fee"],
  ])("classifies %s %s alike from both endpoints", (dexId, name, fee, qualityMultiplier, poolType) => {
    const parsed = parseCgPool(makeCgPool({ dexId, name }) as never, "bsc")!;
    const multi = classifyCgPool(parsed, { pool_fee_percentage: fee });
    expect(multi).toMatchObject({ qualityMultiplier, poolType });
    expect(classifyCgPool(parsed, {})).toEqual(multi);
  });

  it("drops invalid numeric fields instead of emitting NaN", () => {
    const parsed = parseCgPool(
      makeCgPool({
        feePct: "not-a-number",
        lockedLiquidityPct: "bad-value",
        basePriceUsd: "1.0",
        quotePriceUsd: "0.3",
      }) as never,
      "ethereum",
    );

    expect(parsed).not.toBeNull();

    const classified = classifyCgPool(parsed!, {
      pool_fee_percentage: "not-a-number",
      locked_liquidity_percentage: "bad-value",
    });

    expect(classified.feePercentage).toBeNull();
    expect(classified.lockedLiquidityPct).toBeNull();
    expect(classified.balanceRatio).toBeNull();
  });

  it("preserves non-EVM pool and token address case while normalizing EVM addresses", () => {
    const raw = makeCgPool({ address: "PoolCase", baseAddress: "MintCase", quoteAddress: "QuoteCase" }) as never;

    expect(parseCgPool(raw, "solana")).toMatchObject({
      poolAddress: "PoolCase",
      baseTokenAddress: "MintCase",
      quoteTokenAddress: "QuoteCase",
    });
    expect(parseCgPool(raw, "ethereum")).toMatchObject({
      poolAddress: "poolcase",
      baseTokenAddress: "mintcase",
      quoteTokenAddress: "quotecase",
    });
  });
});

function makeTicker(overrides: Partial<CgTicker> = {}): CgTicker {
  return {
    base: "USDC",
    target: "USD",
    market: { name: "Example Exchange", identifier: "example" },
    converted_last: { usd: 1.0 },
    converted_volume: { usd: 10_000 },
    bid_ask_spread_percentage: 0.1,
    is_anomaly: false,
    is_stale: false,
    trust_score: null,
    ...overrides,
  };
}

describe("CoinGecko tickers shared helpers", () => {
  it("filters out stale, anomalous, non-USD, and low-volume tickers", () => {
    const filtered = filterValidCgTickers([
      makeTicker(),
      makeTicker({ is_stale: true, market: { name: "Stale", identifier: "stale" } }),
      makeTicker({ is_anomaly: true, market: { name: "Anomaly", identifier: "anomaly" } }),
      makeTicker({ market: { name: "No Trust", identifier: "no-trust" } }),
      makeTicker({ target: "EUR", target_coin_id: undefined, market: { name: "EUR", identifier: "eur" } }),
      makeTicker({ target: "USDT", target_coin_id: "tether", market: { name: "USDT", identifier: "usdt" } }),
      makeTicker({ converted_volume: { usd: 999 }, market: { name: "Tiny", identifier: "tiny" } }),
      makeTicker({ converted_last: { usd: 0 }, market: { name: "Zero Price", identifier: "zero-price" } }),
      makeTicker({ market: { name: "Missing Id", identifier: "" } }),
    ]);

    expect(filtered.map((ticker) => ticker.market.identifier)).toEqual(["example", "no-trust", "usdt"]);
  });

  it("aggregates valid tickers by exchange and computes weighted prices", () => {
    const aggregates = aggregateCgTickersByExchange([
      makeTicker({
        market: { name: "Kinesis", identifier: "kinesis" },
        converted_last: { usd: 1.0 },
        converted_volume: { usd: 20_000 },
      }),
      makeTicker({
        market: { name: "Kinesis", identifier: "kinesis" },
        converted_last: { usd: 0.99 },
        converted_volume: { usd: 10_000 },
      }),
      makeTicker({
        market: { name: "Kraken", identifier: "kraken" },
        converted_last: { usd: 1.01 },
        converted_volume: { usd: 5_000 },
      }),
    ]);

    expect(aggregates.get("kinesis")).toEqual({
      name: "Kinesis",
      volumeUsd: 30_000,
      priceVolumeWeightedSum: 29_900,
    });
    expect(aggregates.get("kraken")).toEqual({
      name: "Kraken",
      volumeUsd: 5_000,
      priceVolumeWeightedSum: 5_050,
    });
  });

  it("retains the oldest contributing trade and excludes undated or future prices and volume", () => {
    const summaries = buildCgTickerExchangeSummaries(aggregateCgTickersByExchange([
      makeTicker({ last_traded_at: "2023-11-14T20:13:20Z" }),
      makeTicker({ last_traded_at: "2023-11-14T21:13:20Z" }),
      makeTicker({ last_traded_at: undefined, converted_last: { usd: 0.1 } }),
      makeTicker({ last_traded_at: "2033-11-14T21:13:20Z", converted_last: { usd: 0.1 } }),
    ], 1_700_000_000));
    expect(buildCgTickerPriceObservations("usdc-circle", summaries)[0]).toMatchObject({
      observedAt: 1_699_992_800, price: 1, observedVolumeUsd: 20_000,
    });
  });

  it("builds price-only observations with plausibility gating", () => {
    const summaries = buildCgTickerExchangeSummaries(
      new Map([
        [
          "kinesis",
          {
            name: "Kinesis",
            volumeUsd: 20_000,
            priceVolumeWeightedSum: 20_000,
          },
        ],
        [
          "tiny",
          {
            name: "Tiny Exchange",
            volumeUsd: 10_000,
            priceVolumeWeightedSum: 12_000,
          },
        ],
      ]),
    );

    expect(summaries).toEqual([
      {
        exchangeId: "kinesis",
        exchangeName: "Kinesis",
        volumeUsd: 20_000,
        priceUsd: 1,
      },
      {
        exchangeId: "tiny",
        exchangeName: "Tiny Exchange",
        volumeUsd: 10_000,
        priceUsd: 1.2,
      },
    ]);

    const priceObs = buildCgTickerPriceObservations("usdc-circle", summaries);

    expect(priceObs).toEqual([
      {
        price: 1,
        observedAt: null,
        tvl: 0,
        observedVolumeUsd: 20_000,
        chain: "orderbook",
        protocol: "cg-ticker-kinesis",
        sourceFamily: "cg_tickers",
        poolKey: "orderbook:kinesis:usdc-circle",
        identityConfidence: "exact",
      },
    ]);
  });

  it("weights ticker prices by observed flow independently of supplied synthetic TVL or depth", () => {
    const summaries = buildCgTickerExchangeSummaries(aggregateCgTickersByExchange([
      makeTicker({ cost_to_move_down_usd: 5, cost_to_move_up_usd: 500_000 }),
    ]));
    const [observation] = buildCgTickerPriceObservations("usdc-circle", summaries);
    expect(observation.tvl).toBe(0);
    expect(dexPriceEvidenceWeight(observation)).toBe(10_000);
    expect(dexPriceEvidenceWeight({ ...observation, tvl: 30_000_000 })).toBe(10_000);
    expect(dexPriceEvidenceWeight({ ...observation, observedVolumeUsd: undefined })).toBe(0);
    expect(dexPriceEvidenceWeight({ price: 1, tvl: 50_000, chain: "ethereum", protocol: "curve", sourceFamily: "direct_api" })).toBe(50_000);
  });
});

const GT_POOL_FIXTURE: GtPool = {
  id: "ethereum_0xpool",
  type: "pool",
  attributes: {
    address: "0xPool",
    name: "USDC / USDT",
    pool_created_at: "2024-01-01T00:00:00.000Z",
    base_token_price_usd: "1.0",
    quote_token_price_usd: "0.9998",
    reserve_in_usd: "12345.67",
    volume_usd: { h24: "54321.1" },
  },
  relationships: {
    base_token: { data: { id: "ethereum_0xbase", type: "token" } },
    quote_token: { data: { id: "ethereum_0xquote", type: "token" } },
    dex: { data: { id: "uniswap-v3", type: "dex" } },
  },
};

describe("geckoterminal shared helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("encodes provider-native token identities exactly once in the request path", async () => {
    const tokenAddress =
      "factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/inj1qspaxnztkkzahvp6scq6xfpgafejmj2td83r9j";
    const expectedUrl =
      "https://api.geckoterminal.com/api/v2/networks/injective/tokens/factory%2Finj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk%2Finj1qspaxnztkkzahvp6scq6xfpgafejmj2td83r9j/pools?page=1";
    const fetchMock = mockFetch([{ match: expectedUrl, body: { data: [] } }], {
      requireMatch: true,
      strictUrl: true,
    });

    await expect(fetchGtTokenPools(tokenAddress, "injective")).resolves.toMatchObject({
      rows: [],
      complete: true,
    });
    expect(fetchMock.getHistory().map((entry) => entry.url)).toEqual([expectedUrl]);
  });

  it("keeps first-page rows but reports an incomplete scan when a later page fails", async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => ({
      ...GT_POOL_FIXTURE,
      id: `ethereum_0xpool${index}`,
    }));
    mockFetch([
      { match: "/pools?page=1", body: { data: firstPage } },
      { match: "/pools?page=2", body: { error: "rate limited" }, status: 429 },
    ], { requireMatch: true });

    const result = await fetchGtTokenPools("0xtoken", "eth");

    expect(result.rows).toHaveLength(20);
    expect(result.complete).toBe(false);
    expect(result.failedAfterRows).toBe(20);
  });

  it.each([{}, { data: null }, { data: {} }, { status: "upstream unavailable" }, null])(
    "rejects a malformed first-page envelope instead of certifying an empty census: %j",
    async (body) => {
      mockFetch([{ match: "/pools?page=1", body }], { requireMatch: true });
      const deployment = {
        chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6,
      };
      const reading = await fetchGtTokenPools(deployment.address, "eth").then(
        (page) => ({ status: "success" as const, paginationComplete: page.complete }),
        (error: unknown) => {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toMatch(/malformed-page/);
          return { status: "failure" as const };
        },
      );
      expect(reading.status).toBe("failure");
      const outcomes = classifyDexDeploymentOutcomes({
        stablecoinId: "test", deployments: [deployment], pools: [], nowSec: 100,
        providerChecks: [{ ...deployment, provider: "geckoterminal", ...reading }],
      });
      expect(outcomes[0]?.outcome).toBe("provider_inaccessible");
    },
  );

  it("retains prior rows without exhaustive authority after a malformed later page", async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => ({
      ...GT_POOL_FIXTURE,
      id: `ethereum_0xpool${index}`,
    }));
    mockFetch([
      { match: "/pools?page=1", body: { data: firstPage } },
      { match: "/pools?page=2", body: { data: null } },
    ], { requireMatch: true });
    await expect(fetchGtTokenPools("0xtoken", "eth")).resolves.toEqual({
      rows: firstPage, complete: false, cappedAtMaxPages: false, failedAfterRows: 20,
    });
  });

  it.each([
    { body: { data: [] }, status: 200 },
    { body: { error: "not found" }, status: 404 },
  ])("preserves genuine empty and supported 404 success at status $status", async (response) => {
    mockFetch([{ match: "/pools?page=1", ...response }], { requireMatch: true });
    await expect(fetchGtTokenPools("0xtoken", "eth")).resolves.toEqual({
      rows: [], complete: true, cappedAtMaxPages: false, failedAfterRows: null,
    });
  });

  it("refuses an over-cap token-pool page instead of buffering it into the isolate", async () => {
    const oversizedPage = Array.from({ length: 4_000 }, (_, index) => ({
      ...GT_POOL_FIXTURE,
      id: `ethereum_0xpool${index}`,
    }));
    mockFetch([{ match: "/pools?page=1", body: { data: oversizedPage } }], { requireMatch: true });

    await expect(fetchGtTokenPools("0xtoken", "eth")).rejects.toThrow(/token-pools request failed/);
  });

  it("normalizes raw GT pools into crawl-helper shape", () => {
    expect(parseGtPool(GT_POOL_FIXTURE, "ethereum")).toEqual({
      dexId: "uniswap-v3",
      poolAddress: "0xpool",
      tvlUsd: 12345.67,
      volume24hUsd: 54321.1,
      baseTokenAddress: "0xbase",
      quoteTokenAddress: "0xquote",
      baseTokenPriceUsd: 1,
      quoteTokenPriceUsd: 0.9998,
      createdAt: "2024-01-01T00:00:00.000Z",
      poolName: "USDC / USDT",
    });
  });

  it.each(["123.4usd", "", " ", "0x10", "Infinity", "1e999"])(
    "withholds malformed numeric scalars instead of admitting a prefix: %j",
    (value) => {
      const parsed = parseGtPool({
        ...GT_POOL_FIXTURE,
        attributes: {
          ...GT_POOL_FIXTURE.attributes,
          reserve_in_usd: value, base_token_price_usd: value, quote_token_price_usd: value,
          base_token_price_quote_token: value, quote_token_price_base_token: value,
          base_token_price_native_currency: value, quote_token_price_native_currency: value,
          volume_usd: { h24: value },
        },
      }, "ethereum")!;
      expect(parsed.tvlUsd).toBeNaN();
      expect(parsed.baseTokenPriceUsd).toBeNaN();
      expect(parsed.quoteTokenPriceUsd).toBeNaN();
      expect(parsed.volume24hUsd).toBeNull();
      expect(parsed.baseTokenPriceQuoteToken).toBeNull();
      expect(parsed.quoteTokenPriceBaseToken).toBeNull();
      expect(parsed.baseTokenPriceNativeCurrency).toBeNull();
      expect(parsed.quoteTokenPriceNativeCurrency).toBeNull();
    },
  );

  it("preserves full signed decimals, exponent notation and genuine zero volume", () => {
    const parsed = parseGtPool({
      ...GT_POOL_FIXTURE,
      attributes: {
        ...GT_POOL_FIXTURE.attributes, reserve_in_usd: " +12345.67 ",
        base_token_price_usd: "+1e0", quote_token_price_usd: ".9998",
        base_token_price_quote_token: "1.", volume_usd: { h24: "0" },
      },
    }, "ethereum")!;
    expect(parsed).toMatchObject({
      tvlUsd: 12345.67, baseTokenPriceUsd: 1, quoteTokenPriceUsd: 0.9998,
      baseTokenPriceQuoteToken: 1, volume24hUsd: 0,
    });
  });

  it.each([
    ["absent volume object", null, null],
    ["null h24", { h24: null }, null],
    ["unparseable h24", { h24: "n/a" }, null],
    ["negative h24", { h24: "-5" }, null],
    ["explicit zero", { h24: "0" }, 0],
  ] as const)("keeps %s as %s instead of a fresh zero", (_name, volumeUsd, expected) => {
    const pool = { ...GT_POOL_FIXTURE, attributes: { ...GT_POOL_FIXTURE.attributes, volume_usd: volumeUsd } } as GtPool;
    expect(parseGtPool(pool, "ethereum")?.volume24hUsd).toBe(expected);
  });

  it("drops pools with missing relationship data instead of throwing", () => {
    const malformed = {
      ...GT_POOL_FIXTURE,
      relationships: {
        ...GT_POOL_FIXTURE.relationships,
        dex: { data: null },
      },
    } as unknown as GtPool;

    expect(parseGtPool(malformed, "ethereum")).toBeNull();
  });

  it("preserves case for non-EVM pool and token identities", () => {
    const solanaPool = {
      ...GT_POOL_FIXTURE,
      attributes: { ...GT_POOL_FIXTURE.attributes, address: "PoolCase" },
      relationships: {
        ...GT_POOL_FIXTURE.relationships,
        base_token: { data: { id: "solana_MintCase", type: "token" } },
        quote_token: { data: { id: "solana_QuoteCase", type: "token" } },
      },
    } as GtPool;

    expect(parseGtPool(solanaPool, "solana")).toMatchObject({
      poolAddress: "PoolCase",
      baseTokenAddress: "MintCase",
      quoteTokenAddress: "QuoteCase",
    });
  });

  it("derives the correct GT pool type labels", () => {
    expect(getGtPoolType("uniswap-v3")).toBe("gt-concentrated");
    expect(getGtPoolType("uniswap-v4")).toBe("gt-concentrated");
    expect(getGtPoolType("pancakeswap-v3")).toBe("gt-concentrated");
    expect(getGtPoolType("curve-stable")).toBe("gt-stable-amm");
    expect(getGtPoolType("camelot")).toBe("gt-amm");
  });

  it("does not misclassify DEX IDs that merely contain v3/v4 substrings", () => {
    expect(getGtPoolType("traderv3-stable")).toBe("gt-stable-amm");
    expect(getGtPoolType("solidv4")).toBe("gt-amm");
  });
});
